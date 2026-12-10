//! The write tools (agents/board-editing). Each builds ordinary operations,
//! applies them through `boards::apply` like any client's, announces them,
//! and answers with what actually changed, read back from the board.

use serde_json::{Value, json};
use uuid::Uuid;

use crate::AppState;
use crate::NOW;
use crate::agent::board::{Anchored, BoardData, Fail, db_fail, find_board, short_time};
use crate::agent::confirm::{self, Answer, Step};
use crate::agent::diagram::Extracted;
use crate::agent::place::{self, LinkEnd, Rect, Scene, Segment, Side};
use crate::agent::read::describe;
use crate::agent::status::{Status, status_of};
use crate::agent::{Caller, Out, arg_i64, arg_str, opt_str};
use crate::boards::{self, Anchor, Content, ItemRow, Op, Task, Transform};

use crate::boards::LINK_TYPES;
const TASK_STATES: [&str; 4] = ["todo", "doing", "done", "blocked"];

pub async fn run(
    app: &AppState,
    caller: &Caller,
    tool: &str,
    params: &Value,
) -> Result<Step, Fail> {
    let args = &params.get("arguments").cloned().unwrap_or(json!({}));
    if let Err(wait) = app.agent_writes.take(&caller.key()) {
        return Err(format!(
            "Too many changes from this agent in one minute (the limit is {}). Wait {wait} seconds, then continue.",
            crate::agent::AGENT_WRITES_PER_MINUTE
        ));
    }
    if let Some(earlier) = remembered(app, caller, args).await? {
        return Ok(Step::Done(earlier));
    }
    let step = match tool {
        "item_create" => item_create(app, caller, args, params).await?,
        "app_create" => {
            let mut a = args.clone();
            a["kind"] = json!("app");
            item_create(app, caller, &a, params).await?
        }
        "item_edit" => item_edit(app, caller, args, params).await?,
        "item_delete" => item_delete(app, caller, args, params).await?,
        "tasks" => Step::Done(tasks(app, caller, args).await?),
        // A run writes (an output, task changes): it counts like any write.
        "app_run" => Step::Done(app_run(app, caller, args).await?),
        "link" => Step::Done(link(app, caller, args).await?),
        "unlink" => Step::Done(unlink(app, caller, args).await?),
        "arrange" => Step::Done(arrange(app, caller, args).await?),
        "tidy" => Step::Done(tidy(app, caller, args).await?),
        _ => Step::Done(group_create(app, caller, args).await?),
    };
    // A question is not an answer: only what was finally done is kept, so
    // the retry carrying the person's answer runs (design: Guard).
    if let Step::Done(out) = &step {
        remember(app, caller, args, out).await?;
    }
    Ok(step)
}

// --- agents propose; people decide (agents/board-editing) --------------------------

/// The key the decision guard's confirmation travels under, both ways.
const CONFIRM_STATUS: &str = "confirm_status";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Write {
    Create,
    Edit,
    Delete,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Guard {
    Free,
    /// Needs the person's yes; what would happen, as a verb phrase.
    Confirm(String),
}

fn words(s: Option<&Status>) -> String {
    s.map_or_else(|| "no status".into(), Status::label)
}

/// Whether an agent's write needs its person's confirmation, from the note's
/// status before (none for a create) and after (none for a delete).
pub fn guard(before: Option<&Status>, after: Option<&Status>, write: Write) -> Guard {
    let accepted = before.is_some_and(|s| s.is("decision", "accepted"));
    if write == Write::Delete {
        return if accepted || before.is_some_and(|s| s.is("question", "open")) {
            Guard::Confirm(format!("delete a note whose status is {}", words(before)))
        } else {
            Guard::Free
        };
    }
    let same = |a: Option<&Status>, b: Option<&Status>| match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) if a.state.is_some() || b.state.is_some() => {
            a.kind == b.kind && a.state == b.state
        }
        (Some(a), Some(b)) => a.raw.eq_ignore_ascii_case(&b.raw),
        _ => false,
    };
    let settles = !same(before, after)
        && !after.is_some_and(|s| s.is("decision", "proposed") || s.is("question", "open"));
    match (settles, write) {
        (true, Write::Create) => {
            Guard::Confirm(format!("create a note whose status is {}", words(after)))
        }
        (true, _) => Guard::Confirm(format!(
            "change a note's status from {} to {}",
            words(before),
            words(after)
        )),
        (false, Write::Edit) if accepted => Guard::Confirm("edit an accepted decision".into()),
        _ => Guard::Free,
    }
}

/// What the guard lets through: go ahead (and whether the person said yes),
/// or stop with this answer.
enum Gate {
    Go { confirmed: bool },
    Stop(Step),
}

/// Asks the person when the guard says so. `what` names the note, as
/// `n10 "ADR-2 · Sign at send time"`; `detail` adds to the reason ("3 lines").
fn gate(
    caller: &Caller,
    params: &Value,
    guard: Guard,
    what: &str,
    detail: &str,
) -> Result<Gate, Fail> {
    let Guard::Confirm(reason) = guard else {
        return Ok(Gate::Go { confirmed: false });
    };
    let person = caller.person();
    let instead = format!(
        "Instead, write a proposed decision (a note with `Status: Proposed`) that supersedes it and link the two, or add your findings and leave the status as it is; {person} can change a status from the note's status chip on the board."
    );
    if !confirm::can_ask(params) {
        return Err(format!(
            "This would {reason} ({what}{detail}), which needs {person}'s confirmation, and this client did not say it can ask them (no form elicitation capability). Nothing changed. {instead}"
        ));
    }
    match confirm::answer(params, CONFIRM_STATUS) {
        None => Ok(Gate::Stop(confirm::ask(
            CONFIRM_STATUS,
            &format!(
                "{} for {person} wants to {reason}: {what}{detail}.",
                caller.agent
            ),
            &format!("Allow: {reason}"),
            &format!(
                "Asked {person} to confirm: {reason} ({what}). Nothing changes until they confirm. If no question reached them, this client cannot ask. {instead}"
            ),
        ))),
        Some(Answer::No(action)) => Ok(Gate::Stop(Step::Done(Out::text(format!(
            // Only what came back: a client can decline without asking anyone.
            "Not confirmed: your client answered \"{action}\" to {reason} ({what}). Nothing changed. If {person} says they were not asked, this client cannot show the question. {instead}"
        ))))),
        Some(Answer::Yes) => Ok(Gate::Go { confirmed: true }),
    }
}

fn confirmed_by(caller: &Caller, confirmed: bool) -> String {
    if confirmed {
        format!(" Confirmed by {}.", caller.person())
    } else {
        String::new()
    }
}

fn request_id(args: &Value) -> Option<String> {
    opt_str(args, "request_id").map(|r| r.chars().take(200).collect::<String>())
}

/// The first answer to this `request_id`, when the agent is retrying.
pub async fn remembered(
    app: &AppState,
    caller: &Caller,
    args: &Value,
) -> Result<Option<Out>, Fail> {
    let Some(rid) = request_id(args) else {
        return Ok(None);
    };
    let earlier: Option<String> = sqlx::query_scalar(
        "SELECT result FROM agent_request WHERE session_id = ? AND request_id = ?",
    )
    .bind(caller.key())
    .bind(&rid)
    .fetch_optional(&app.db)
    .await
    .map_err(db_fail)?;
    Ok(earlier.map(|earlier| {
        let v: Value = serde_json::from_str(&earlier).unwrap_or(Value::Null);
        let mut out = Out::text(format!(
            "(Already done for request_id \"{rid}\"; nothing was applied again.)\n{}",
            v["text"].as_str().unwrap_or("")
        ));
        out.structured = v.get("structured").cloned().filter(|s| !s.is_null());
        out
    }))
}

/// Keeps this answer for a day under the call's `request_id`, if it has one.
pub async fn remember(
    app: &AppState,
    caller: &Caller,
    args: &Value,
    out: &Out,
) -> Result<(), Fail> {
    let Some(rid) = request_id(args) else {
        return Ok(());
    };
    sqlx::query(
        "INSERT OR REPLACE INTO agent_request (session_id, request_id, result) VALUES (?, ?, ?)",
    )
    .bind(caller.key())
    .bind(&rid)
    .bind(json!({ "text": out.text, "structured": out.structured }).to_string())
    .execute(&app.db)
    .await
    .map_err(db_fail)?;
    sqlx::query(
        "DELETE FROM agent_request WHERE at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day')",
    )
    .execute(&app.db)
    .await
    .map_err(db_fail)?;
    Ok(())
}

/// Stamps, applies and announces a batch as the agent: the same path as a
/// person's batch through `POST /boards/{id}/operations`.
async fn commit(app: &AppState, caller: &Caller, board: Uuid, ops: Vec<Op>) -> Result<i64, Fail> {
    Ok(commit_pushing(app, caller, board, ops).await?.0)
}

/// [`commit`], also returning the ids of items the board pushed aside
/// (canvas/collision): the ops the server appended after the batch.
async fn commit_pushing(
    app: &AppState,
    caller: &Caller,
    board: Uuid,
    mut ops: Vec<Op>,
) -> Result<(i64, Vec<String>), Fail> {
    let sent = ops.len();
    let at: String = sqlx::query_scalar(sqlx::AssertSqlSafe(format!("SELECT {NOW}")))
        .fetch_one(&app.db)
        .await
        .map_err(db_fail)?;
    let actor = caller.actor();
    for op in &mut ops {
        op.stamp(&actor, &at);
    }
    let (from, to) = boards::apply(app, &board, &mut ops, &actor)
        .await
        .map_err(|e| e.detail)?;
    app.rooms.announce(&board, None, from, to, &ops);
    let mut pushed: Vec<String> = ops[sent..]
        .iter()
        .filter_map(|op| op.item_id())
        .map(|i| i.to_string())
        .collect();
    pushed.dedup();
    Ok((to, pushed))
}

// --- placement ------------------------------------------------------------------

struct Where {
    side: Side,
    target: Rect,
    group: Option<String>,
    said: String,
    /// The target's ref (`d1`, `g2`), or empty when none was named.
    name: String,
}

/// `near`/`below`/`right_of`/`in` from the arguments, or beside what changed
/// last when none is given.
async fn whereabouts(app: &AppState, b: &BoardData, args: &Value) -> Result<Where, Fail> {
    for (key, side, word) in [
        ("in", Side::In, "in"),
        ("below", Side::Below, "below"),
        ("right_of", Side::RightOf, "right of"),
        ("near", Side::Near, "beside"),
    ] {
        let Some(r) = opt_str(args, key) else {
            continue;
        };
        if r.trim_start().starts_with(['g', 'G']) && !r.contains('#') && b.resolve_item(r).is_err()
        {
            let g = b.resolve_group(r)?;
            let members: Vec<Rect> = b
                .items
                .iter()
                .filter(|i| i.group_id.as_deref() == Some(g.id.as_str()))
                .map(Rect::of)
                .collect();
            let target = Rect::around(&members).unwrap_or(Rect {
                x: 0.0,
                y: 0.0,
                w: 0.0,
                h: 0.0,
            });
            let group = (side == Side::In).then(|| g.id.clone());
            return Ok(Where {
                side,
                target,
                group,
                said: format!("{word} {}", g.short_ref()),
                name: g.short_ref(),
            });
        }
        if side == Side::In {
            return Err(format!(
                "'in' takes a group or frame ref like g2, not '{r}'. Use near, below or right_of for an item."
            ));
        }
        let (item, _) = b.resolve_anchor(r, false)?;
        return Ok(Where {
            side,
            target: Rect::of(item),
            group: None,
            said: format!("{word} {}", item.short_ref()),
            name: item.short_ref(),
        });
    }
    // Nowhere named: beside the most recently changed item that still exists.
    let recent: Vec<String> = sqlx::query_scalar(
        "SELECT json_extract(body, '$.itemId') FROM canvas_operation WHERE canvas_id = ? AND json_extract(body, '$.itemId') IS NOT NULL
          ORDER BY revision DESC LIMIT 50",
    )
    .bind(b.id.to_string())
    .fetch_all(&app.db)
    .await
    .map_err(db_fail)?;
    let near = recent.iter().find_map(|id| b.item(id)).or(b.items.last());
    Ok(match near {
        Some(i) => Where {
            side: Side::Near,
            target: Rect::of(i),
            group: None,
            said: format!("beside {} (changed last)", i.short_ref()),
            name: i.short_ref(),
        },
        None => Where {
            side: Side::Near,
            target: Rect {
                x: 0.0,
                y: 0.0,
                w: 0.0,
                h: 0.0,
            },
            group: None,
            said: "at the centre of the empty board".into(),
            name: String::new(),
        },
    })
}

/// The board as placement sees it (agents/placement, design D2): what nothing
/// may overlap, what a new line may cross, and the links that count.
struct Layout {
    /// Items, and each group's outline as one body, minus `inside`'s.
    obstacles: Vec<Rect>,
    /// Every item, with its ref, for crossings.
    items: Vec<(Rect, String)>,
    /// Group outlines with their refs, for reporting what a line crosses.
    outlines: Vec<(Rect, String)>,
    /// Links with at least one collision-on end.
    segments: Vec<Segment>,
}

fn layout(b: &BoardData, except: &[&str], inside: Option<&str>) -> Layout {
    let pad = crate::collision::GROUP_PAD;
    let mut outlines = vec![];
    for g in &b.groups {
        let members: Vec<Rect> = b
            .items
            .iter()
            .filter(|i| {
                i.group_id.as_deref() == Some(g.id.as_str()) && !except.contains(&i.id.as_str())
            })
            .map(Rect::of)
            .collect();
        if let Some(r) = Rect::around(&members) {
            outlines.push((
                Rect {
                    w: r.w + 2.0 * pad,
                    h: r.h + 2.0 * pad,
                    ..r
                },
                g.short_ref(),
                g.id.clone(),
            ));
        }
    }
    let items: Vec<(Rect, String)> = b
        .items
        .iter()
        .filter(|i| !except.contains(&i.id.as_str()))
        .map(|i| (Rect::of(i), i.short_ref()))
        .collect();
    let mut obstacles: Vec<Rect> = items.iter().map(|(r, _)| *r).collect();
    obstacles.extend(
        outlines
            .iter()
            .filter(|o| Some(o.2.as_str()) != inside)
            .map(|o| o.0),
    );
    let segments = b
        .links
        .iter()
        .filter_map(|l| {
            let (from, to) = (b.item(&l.from_item)?, b.item(&l.to_item)?);
            if except.contains(&from.id.as_str())
                || except.contains(&to.id.as_str())
                || !(b.collides(from) || b.collides(to))
            {
                return None;
            }
            Some(place::segment(
                &place::anchor_box(from, l.from_element.as_deref()),
                &place::anchor_box(to, l.to_element.as_deref()),
            ))
        })
        .collect();
    Layout {
        obstacles,
        items,
        outlines: outlines.into_iter().map(|(r, n, _)| (r, n)).collect(),
        segments,
    }
}

/// The far end of each link an existing item has, with how to name it.
fn link_ends(b: &BoardData, item: &ItemRow) -> Vec<(LinkEnd, String)> {
    b.links
        .iter()
        .filter_map(|l| {
            let (other, element) = if l.from_item == item.id {
                (b.item(&l.to_item)?, l.to_element.as_deref())
            } else if l.to_item == item.id {
                (b.item(&l.from_item)?, l.from_element.as_deref())
            } else {
                return None;
            };
            Some((
                LinkEnd {
                    anchor: place::anchor_box(other, element),
                    owner: Rect::of(other),
                },
                b.anchor_text(&other.id, element),
            ))
        })
        .collect()
}

/// Where a placed item went and how its links lie, in one line
/// (agents/placement, design D8): "n7 right of d1 · link to d1#Connect 96px,
/// crosses nothing".
fn placed_line(
    who: &str,
    spot: &Rect,
    at: &Where,
    ends: &[(LinkEnd, String)],
    l: &Layout,
) -> String {
    let mut line = if at.name.is_empty() || at.side == Side::In {
        format!("{who} {}", at.said)
    } else if !ends.is_empty() && place::gap_between(spot, &at.target) > 4.0 * place::GRID {
        format!("{who} placed by its links, away from {}", at.name)
    } else {
        format!("{who} {} {}", place::side_of(spot, &at.target), at.name)
    };
    let mut crossing = false;
    let rects: Vec<Rect> = l.items.iter().map(|(r, _)| *r).collect();
    for (end, label) in ends {
        // Crossings and length are the route's, as the board draws it; other
        // links still meet it as the straight line between its ends.
        let s = place::segment(spot, &end.anchor);
        let route = place::route_to(&rects, spot, end);
        let mut crossed: Vec<String> = l
            .items
            .iter()
            .filter(|(r, _)| *r != end.owner && r != spot && route.hits(r))
            .map(|(_, n)| n.clone())
            .collect();
        // A frame counts when the line enters it from outside, not when it
        // runs between two of its own members.
        crossed.extend(
            l.outlines
                .iter()
                .filter(|(r, _)| {
                    route.hits(r) && !end.owner.overlaps(r, 0.0) && !spot.overlaps(r, 0.0)
                })
                .map(|(_, n)| n.clone()),
        );
        let lines = l.segments.iter().filter(|o| place::crosses(&s, o)).count();
        if lines > 0 {
            crossed.push(if lines == 1 {
                "1 link".into()
            } else {
                format!("{lines} links")
            });
        }
        crossing |= !crossed.is_empty();
        line.push_str(&format!(
            " · link to {label} {}px, crosses {}",
            route.length.round(),
            if crossed.is_empty() {
                "nothing".into()
            } else {
                crossed.join(", ")
            }
        ));
    }
    if crossing {
        line.push_str(" (no nearby spot was free of crossings)");
    }
    line
}

fn moved_aside(b: &BoardData, pushed: &[String]) -> String {
    let refs: Vec<String> = pushed
        .iter()
        .filter_map(|id| b.item(id))
        .map(|i| i.short_ref())
        .collect();
    if refs.is_empty() {
        String::new()
    } else {
        format!(" Moved aside: {}.", refs.join(", "))
    }
}

fn transform(r: Rect) -> Transform {
    Transform {
        x: r.x,
        y: r.y,
        width: r.w,
        height: r.h,
        rotation: 0.0,
    }
}

fn group_members(b: &BoardData, group: &str, add: &[String], remove: &[&str]) -> Vec<Uuid> {
    let mut ids: Vec<String> = b
        .items
        .iter()
        .filter(|i| i.group_id.as_deref() == Some(group) && !remove.contains(&i.id.as_str()))
        .map(|i| i.id.clone())
        .collect();
    ids.extend(add.iter().cloned());
    ids.iter().filter_map(|i| Uuid::parse_str(i).ok()).collect()
}

fn anchor(item: &ItemRow, element: Option<String>) -> Anchor {
    Anchor {
        item_id: Uuid::parse_str(&item.id).unwrap(),
        element,
    }
}

fn link_type(args: &Value, key: &str) -> Result<String, Fail> {
    let t = arg_str(args, key)?.trim().to_lowercase();
    if LINK_TYPES.contains(&t.as_str()) {
        Ok(t)
    } else {
        Err(format!(
            "Link type '{t}' is not one of {}.",
            LINK_TYPES.join(", ")
        ))
    }
}

// --- the effect of a change, read back -----------------------------------------------

/// Elements added and removed, and links that broke or were repaired, when a
/// diagram's source changed between two readings of the board.
fn diagram_effect(before: &BoardData, after: &BoardData, item_id: &str) -> Vec<String> {
    let mut lines = vec![];
    // One element out and one in reads as a rename: the hint can name both.
    let mut renamed: Option<(String, String)> = None;
    let (Some(old), Some(new)) = (before.item(item_id), after.item(item_id)) else {
        return lines;
    };
    if new.kind != "diagram" {
        return lines;
    }
    match (before.structure(old), after.structure(new)) {
        (Some(Extracted::Known(a)), Some(Extracted::Known(n))) => {
            let added: Vec<&String> = n
                .elements
                .iter()
                .filter(|e| !a.elements.contains(e))
                .collect();
            let removed: Vec<&String> = a
                .elements
                .iter()
                .filter(|e| !n.elements.contains(e))
                .collect();
            if let ([gone], [came]) = (removed.as_slice(), added.as_slice()) {
                renamed = Some(((*gone).clone(), (*came).clone()));
            }
            if !added.is_empty() || !removed.is_empty() {
                let mut d: Vec<String> = removed.iter().map(|e| format!("−{e}")).collect();
                d.extend(added.iter().map(|e| format!("+{e}")));
                lines.push(format!("Elements: {}", d.join(", ")));
            }
            if let Some((line, why)) = &n.warning {
                lines.push(format!("⚠ Saved, but line {line} does not parse: {why}. The board keeps showing the last drawing that worked until it does."));
            }
        }
        (_, Some(Extracted::Unsupported(t))) => {
            lines.push(format!("Elements are not extracted for {t}."))
        }
        _ => {}
    }
    for l in after
        .links
        .iter()
        .filter(|l| l.from_item == item_id || l.to_item == item_id)
    {
        let status = |b: &BoardData| {
            (
                b.anchored(&l.from_item, l.from_element.as_deref()),
                b.anchored(&l.to_item, l.to_element.as_deref()),
            )
        };
        let was = status(before);
        let now = status(after);
        let text = format!(
            "{} {} {}",
            after.anchor_text(&l.from_item, l.from_element.as_deref()),
            l.link_type,
            after.anchor_text(&l.to_item, l.to_element.as_deref())
        );
        let broken = |s: (Anchored, Anchored)| s.0 == Anchored::Broken || s.1 == Anchored::Broken;
        if broken(now) && !broken(was) {
            // `link` adds a link; it does not move one. Spell out the move,
            // or an agent adds the new link and leaves the broken one.
            let from = after.anchor_text(&l.from_item, l.from_element.as_deref());
            let to = after.anchor_text(&l.to_item, l.to_element.as_deref());
            let swap = |el: &Option<String>, here: &str| match (&renamed, el) {
                (Some((gone, came)), Some(e)) if e == gone && here == item_id => {
                    format!("{}#{came}", after.ref_of(here))
                }
                _ => after.anchor_text(here, el.as_deref()),
            };
            let (new_from, new_to) = (
                swap(&l.from_element, &l.from_item),
                swap(&l.to_element, &l.to_item),
            );
            lines.push(if new_from != from || new_to != to {
                format!(
                    "Link {text} is now broken. To move it to the renamed element: unlink(from: \"{from}\", to: \"{to}\"), then link(from: \"{new_from}\", to: \"{new_to}\", type: \"{}\").",
                    l.link_type
                )
            } else {
                format!(
                    "Link {text} is now broken. To repair it: unlink(from: \"{from}\", to: \"{to}\"), then link it to the element that is meant — or tell your person."
                )
            });
        } else if broken(was) && !broken(now) {
            lines.push(format!("Link {text} is whole again."));
        }
    }
    lines
}

async fn reload(app: &AppState, b: &BoardData) -> Result<BoardData, Fail> {
    BoardData::load(
        &app.db,
        &crate::agent::board::Board {
            id: b.id,
            title: b.title.clone(),
        },
    )
    .await
}

// --- the tools ------------------------------------------------------------------------

async fn item_create(
    app: &AppState,
    caller: &Caller,
    args: &Value,
    params: &Value,
) -> Result<Step, Fail> {
    let board = find_board(&app.db, arg_str(args, "board")?).await?;
    let b = BoardData::load(&app.db, &board).await?;
    let kind = arg_str(args, "kind")?;
    // The link is validated before anything is created: nothing or everything.
    let link = match args.get("link").filter(|l| l.is_object()) {
        Some(l) => {
            let (to, element) = b.resolve_anchor(arg_str(l, "to")?, true)?;
            Some((
                link_type(l, "type")?,
                anchor(to, element),
                opt_str(l, "view").map(String::from),
            ))
        }
        None => None,
    };
    let (content, size) = match kind {
        "note" => {
            let source = arg_str(args, "source")?;
            if crate::apps::is_lang(source) {
                return Err("That is an app's program: make it an app with app_create(title, source). (For a note about a program, start it with other text.) Nothing was created.".into());
            }
            (
                Content {
                    kind: Some("note".into()),
                    asset: None,
                    lang: None,
                    source: Some(source.into()),
                    title: None,
                    tasks: None,
                    html: None,
                    literals: None,
                    run: None,
                    source_rev: None,
                    setup_rev: None,
                    mcp: None,
                },
                place::estimate("note", source, 0),
            )
        }
        "diagram" => {
            let source = arg_str(args, "source")?;
            let lang =
                opt_str(args, "lang").unwrap_or(if source.trim_start().starts_with("@start") {
                    "plantuml"
                } else {
                    "mermaid"
                });
            (
                Content {
                    kind: Some("diagram".into()),
                    asset: None,
                    lang: Some(lang.into()),
                    source: Some(source.into()),
                    title: None,
                    tasks: None,
                    html: None,
                    literals: None,
                    run: None,
                    source_rev: None,
                    setup_rev: None,
                    mcp: None,
                },
                place::estimate("diagram", source, 0),
            )
        }
        "checklist" => {
            let texts: Vec<String> = args
                .get("tasks")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(|t| t.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            let tasks: Vec<Task> = texts
                .iter()
                .enumerate()
                .map(|(n, text)| Task {
                    id: format!("t{}", n + 1),
                    text: text.clone(),
                    state: "todo".into(),
                    by: None,
                    by_agent: None,
                    by_app: None,
                    at: None,
                })
                .collect();
            let title = opt_str(args, "title").unwrap_or("").to_string();
            (
                Content {
                    kind: Some("checklist".into()),
                    asset: None,
                    lang: None,
                    source: None,
                    title: Some(title),
                    tasks: Some(tasks),
                    html: None,
                    literals: None,
                    run: None,
                    source_rev: None,
                    setup_rev: None,
                    mcp: None,
                },
                place::estimate("checklist", "", texts.len()),
            )
        }
        "image" => {
            let uploader = caller.user.id.clone();
            let asset = match (opt_str(args, "url"), opt_str(args, "data")) {
                (Some(url), None) => crate::agent::import::from_url(app, url, &uploader).await?,
                (None, Some(data)) => {
                    let name = opt_str(args, "filename").map(str::to_string);
                    crate::agent::import::from_data(app, data, name, &uploader).await?
                }
                _ => return Err("An image takes either url (http or https) or data (base64), not both and not neither.".into()),
            };
            // Shown at its own size, up to a width that suits a board.
            let w = (asset.width as f64).min(640.0);
            let h = (w * asset.height as f64 / asset.width as f64).max(1.0);
            (
                Content {
                    kind: Some("image".into()),
                    asset: Some(boards::AssetRef {
                        asset_id: Uuid::parse_str(&asset.id).ok(),
                        intrinsic_width: asset.width,
                        intrinsic_height: asset.height,
                        mime_type: Some(asset.mime_type.clone()),
                    }),
                    lang: None,
                    source: None,
                    title: None,
                    tasks: None,
                    html: None,
                    literals: None,
                    run: None,
                    source_rev: None,
                    setup_rev: None,
                    mcp: None,
                },
                (w, h),
            )
        }
        "app" => {
            let title = arg_str(args, "title")?;
            let html = match opt_str(args, "html") {
                // `source` as it was called before there were programs.
                Some(html) if opt_str(args, "source").is_none() => html,
                _ => arg_str(args, "source")?,
            };
            crate::apps::check_source(html).map_err(|e| format!("{e}. Nothing was created."))?;
            let size = serde_json::to_string(&crate::apps::AppBody {
                title: title.into(),
                html: html.into(),
                ..Default::default()
            })
            .map_or(0, |b| b.len());
            if size > boards::MAX_APP_BODY {
                return Err(format!(
                    "The app is {} KiB; an app's source and title may be at most {} KiB. Nothing was created.",
                    size / 1024,
                    boards::MAX_APP_BODY / 1024
                ));
            }
            (
                Content {
                    kind: Some("app".into()),
                    asset: None,
                    lang: None,
                    source: None,
                    title: Some(title.into()),
                    tasks: None,
                    html: Some(html.into()),
                    literals: match args.get("literals") {
                        None | Some(Value::Null) => None,
                        Some(Value::Object(m)) => Some(m.clone()),
                        Some(_) => return Err("literals must be an object of names to values, e.g. { \"rate\": 0.05 }. Nothing was created.".into()),
                    },
                    run: app_run_mode(args)?,
                    source_rev: None,
                    setup_rev: None,
                    mcp: None,
                },
                // Its view fills the box; it also grows the box to fit what it shows.
                app_size(args, (360.0, 240.0))?,
            )
        }
        other => {
            return Err(format!(
                "kind must be note, diagram, checklist or image, not '{other}'."
            ));
        }
    };
    let at = whereabouts(app, &b, args).await?;
    let made_status = content
        .source
        .as_deref()
        .filter(|_| kind == "note")
        .and_then(status_of);
    let confirmed = match gate(
        caller,
        params,
        guard(None, made_status.as_ref(), Write::Create),
        &format!(
            "a new note \"{}\"",
            crate::agent::status::body(content.source.as_deref().unwrap_or(""))
                .lines()
                .map(|l| l.trim().trim_start_matches('#').trim())
                .find(|l| !l.is_empty())
                .unwrap_or("")
        ),
        "",
    )? {
        Gate::Go { confirmed } => confirmed,
        Gate::Stop(step) => return Ok(step),
    };
    let l = layout(&b, &[], at.group.as_deref());
    let ends: Vec<(LinkEnd, String)> = match &link {
        Some((_, to, _)) => {
            let other = b
                .item(&to.item_id.to_string())
                .ok_or("The link's other end is gone.")?;
            vec![(
                LinkEnd {
                    anchor: place::anchor_box(other, to.element.as_deref()),
                    owner: Rect::of(other),
                },
                b.anchor_text(&other.id, to.element.as_deref()),
            )]
        }
        None => vec![],
    };
    let rects: Vec<Rect> = l.items.iter().map(|(r, _)| *r).collect();
    let scene = Scene {
        obstacles: &l.obstacles,
        items: &rects,
        segments: &l.segments,
        group: None,
    };
    let spot = place::place_linked(
        at.target,
        at.side,
        size,
        &scene,
        &ends.iter().map(|(e, _)| *e).collect::<Vec<_>>(),
    );
    let item_id = Uuid::now_v7();
    let z = b.items.iter().map(|i| i.z).fold(0.0, f64::max) + 1.0;
    let mut ops = vec![Op::ItemCreate {
        item_id,
        transform: transform(spot),
        z,
        content,
        group_id: None,
        appearance: None,
        crop: None,
        // An agent's items are pushed aside by default (canvas/collision).
        collides: Some(
            args.get("collides")
                .and_then(Value::as_bool)
                .unwrap_or(true),
        ),
        text_scale: None,
        short_ref: None,
    }];
    if let Some(g) = &at.group {
        ops.push(Op::GroupMembers {
            group_id: Uuid::parse_str(g).unwrap(),
            member_ids: Some(group_members(&b, g, &[item_id.to_string()], &[])),
        });
    }
    if let Some((ty, to, view)) = &link {
        ops.push(Op::LinkAdd {
            link_id: Uuid::now_v7(),
            from: Anchor {
                item_id,
                element: None,
            },
            to: to.clone(),
            link_type: ty.clone(),
            view: view.clone(),
            path: None,
            name: None,
            by: None,
            by_agent: None,
            at: None,
        });
    }
    let (revision, pushed) = commit_pushing(app, caller, b.id, ops).await?;
    let after = reload(app, &b).await?;
    let made = after
        .item(&item_id.to_string())
        .ok_or("The item was created but could not be read back.")?;
    let mut text = format!(
        "Created {}.",
        placed_line(
            &format!("{} ({})", made.short_ref(), after.kind_of(made)),
            &spot,
            &at,
            &ends,
            &l
        )
    );
    if let Some((ty, to, _)) = &link {
        text.push_str(&format!(
            " Linked {} {ty} {}.",
            made.short_ref(),
            after.anchor_text(&to.item_id.to_string(), to.element.as_deref())
        ));
    }
    if made.kind == "diagram"
        && let Some(e) = after.structure(made)
    {
        match e {
            Extracted::Known(s) => {
                text.push_str(&format!(
                    " Elements: {}.",
                    if s.elements.is_empty() {
                        "none".into()
                    } else {
                        s.elements.join(", ")
                    }
                ));
                if let Some((line, why)) = &s.warning {
                    text.push_str(&format!(" ⚠ Line {line} does not parse: {why}."));
                }
            }
            Extracted::Unsupported(t) => {
                text.push_str(&format!(" Elements are not extracted for {t}."))
            }
        }
    }
    if made.kind == "checklist" {
        let list = after.checklist(made)?;
        text.push_str(&format!(
            " Tasks: {}.",
            list.tasks
                .iter()
                .map(|t| format!("{}/{}", made.short_ref(), t.id))
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    if made.kind == "app" {
        let body = crate::apps::AppBody::parse(made.body.as_deref());
        let open: Vec<String> = crate::apps::declared(&body.html)
            .into_iter()
            .map(|d| d.name)
            .filter(|n| !body.literals.contains_key(n))
            .collect();
        if !open.is_empty() {
            text.push_str(&format!(
                " Inputs to connect, with link(type: \"feeds\") or as literals: {}.",
                open.join(", ")
            ));
        }
        text.push_str(&format!(
            " Then app_run(ref: \"{}\") says whether it works.",
            made.short_ref()
        ));
    }
    text.push_str(&moved_aside(&after, &pushed));
    text.push_str(&format!(" Board is at rev {revision}."));
    text.push_str(&confirmed_by(caller, confirmed));
    let made_ref = made.short_ref();
    Ok(Step::Done(
        Out::text(text)
            .with(json!({ "ref": made_ref, "revision": made.revision, "boardRevision": revision }))
            .touch(b.id, Some(item_id.to_string()), "editing"),
    ))
}

/// Line numbers (1-based) where `needle` starts in `hay`.
fn lines_of(hay: &str, needle: &str) -> Vec<usize> {
    hay.match_indices(needle)
        .map(|(at, _)| hay[..at].matches('\n').count() + 1)
        .collect()
}

async fn stale_message(
    app: &AppState,
    b: &BoardData,
    item: &ItemRow,
    base: i64,
) -> Result<String, Fail> {
    let last: Option<(Option<String>, Option<String>, String, String)> = sqlx::query_as(
        "SELECT actor_id, actor_agent, at, body FROM canvas_operation WHERE canvas_id = ? AND json_extract(body, '$.itemId') = ?
          ORDER BY revision DESC LIMIT 1",
    )
    .bind(b.id.to_string())
    .bind(&item.id)
    .fetch_optional(&app.db)
    .await
    .map_err(db_fail)?;
    let what = last
        .map(|(by, agent, at, body)| {
            let op: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
            format!(
                "; last change {} by {}: {}",
                short_time(&at),
                b.credit(by.as_deref(), agent.as_deref()),
                describe(b, &op)
            )
        })
        .unwrap_or_default();
    Ok(format!(
        "{r} changed since rev {base} (it is at rev {now}{what}). Nothing was applied: item_read(ref: \"{r}\") and make the edit again on what is there now.",
        r = item.short_ref(),
        now = item.revision
    ))
}

/// `run`: `auto` (the default, stored as nothing) or `manual`.
/// An app's box from `width` and `height`, each falling back to `now`.
fn app_size(args: &Value, now: (f64, f64)) -> Result<(f64, f64), Fail> {
    let side = |key: &str, (lo, hi): (i64, i64), was: f64| match args.get(key) {
        None | Some(Value::Null) => Ok(was),
        // Clients send numbers as text, or as floats, too.
        Some(v) => match v
            .as_f64()
            .or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
            .map(|n: f64| n.round() as i64)
        {
            Some(n) if (lo..=hi).contains(&n) => Ok(n as f64),
            _ => Err(format!(
                "{key} must be a whole number of pixels from {lo} to {hi}."
            )),
        },
    };
    Ok((
        side("width", (160, 1600), now.0)?,
        side("height", (120, 1200), now.1)?,
    ))
}

fn app_run_mode(args: &Value) -> Result<Option<String>, Fail> {
    match opt_str(args, "run") {
        None | Some("auto") => Ok(None),
        Some("manual") => Ok(Some("manual".into())),
        Some(other) => Err(format!(
            "run is auto or manual, not {other:?}. Nothing was changed."
        )),
    }
}

/// `item_edit` of an app (agents/apps): its title, its source (one exact
/// passage, or the whole document against `base_rev`), literals to set or
/// clear (a null clears one), and its run mode. One `app.set`, credited to
/// the agent; the board's checks are app_create's.
async fn app_edit(
    app: &AppState,
    caller: &Caller,
    args: &Value,
    b: &BoardData,
    item: &ItemRow,
) -> Result<Out, Fail> {
    let r = item.short_ref();
    let body = crate::apps::AppBody::parse(item.body.as_deref());
    let html = match (
        args.get("old")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty()),
        opt_str(args, "source").or(opt_str(args, "html")),
    ) {
        (Some(from), _) => {
            let to = args
                .get("new")
                .and_then(Value::as_str)
                .ok_or("new is required with old (it may be empty).")?;
            match body.html.matches(from).count() {
                0 => {
                    return Err(format!(
                        "old does not occur in {r}'s source. item_read it with source: true and copy the passage exactly."
                    ));
                }
                1 => Some(body.html.replacen(from, to, 1)),
                n => {
                    return Err(format!(
                        "old occurs {n} times in {r}'s source; nothing was changed. Give a longer passage that occurs once."
                    ));
                }
            }
        }
        (None, Some(whole)) => {
            // ponytail: checked here, not in the op, so a person's edit landing
            // between this check and the commit is overwritten; old/new is safe.
            let base = arg_i64(args, "base_rev").ok_or(
                "base_rev is required with source: the revision item_read showed for this app.",
            )?;
            if base != item.revision {
                return Err(stale_message(app, b, item, base).await?);
            }
            Some(whole.to_string())
        }
        (None, None) => None,
    };
    if let Some(h) = &html {
        crate::apps::check_source(h).map_err(|e| format!("{e}. Nothing was changed."))?;
    }
    let literals = match args.get("literals") {
        None | Some(Value::Null) => None,
        Some(Value::Object(m)) => {
            let mut now = body.literals.clone();
            for (k, v) in m {
                if v.is_null() {
                    now.remove(k);
                } else {
                    now.insert(k.clone(), v.clone());
                }
            }
            Some(now)
        }
        Some(_) => return Err("literals must be an object of names to values (null clears one), e.g. { \"rate\": 0.05 }.".into()),
    };
    let run = match opt_str(args, "run") {
        None => None,
        Some(_) => Some(app_run_mode(args)?.unwrap_or_else(|| "auto".into())),
    };
    let title = opt_str(args, "title").map(String::from);
    let size = app_size(args, (item.width, item.height))?;
    let resized = size != (item.width, item.height);
    if html.is_none() && literals.is_none() && run.is_none() && title.is_none() && !resized {
        return Err(format!(
            "Nothing to change: give {r} a title, its source (old and new, or source with base_rev), literals, run, width or height."
        ));
    }
    let mut said: Vec<String> = Vec::new();
    if resized {
        said.push(format!("sized it {:.0}×{:.0}", size.0, size.1));
    }
    if title.as_deref().is_some_and(|t| *t != body.title) {
        said.push("retitled it".into());
    }
    if html.as_deref().is_some_and(|h| *h != body.html) {
        said.push("changed its source".into());
    }
    if literals.as_ref().is_some_and(|l| *l != body.literals) {
        said.push("set its literals".into());
    }
    let was_manual = body.run.as_deref() == Some("manual");
    match run.as_deref() {
        Some("manual") if !was_manual => {
            said.push("made it manual: it runs only when asked".into())
        }
        Some("auto") if was_manual => said.push("made it automatic".into()),
        _ => {}
    }
    if said.is_empty() {
        return Ok(Out::text(format!("{r} already is that; nothing changed.")));
    }
    let item_id = Uuid::parse_str(&item.id).unwrap();
    let mut ops = vec![Op::AppSet {
        item_id,
        title,
        html,
        literals,
        run,
        mcp_sha256: None,
    }];
    if resized {
        ops.push(Op::ItemTransform {
            item_id,
            transform: Transform {
                rotation: item.rotation,
                ..transform(Rect {
                    x: item.x,
                    y: item.y,
                    w: size.0,
                    h: size.1,
                })
            },
            crop: None,
            text_scale: None,
            settled: false,
        });
    }
    let revision = commit(app, caller, b.id, ops).await?;
    let after = reload(app, b).await?;
    let state = after
        .item(&item.id)
        .map(|i| crate::agent::read::app_state_text(&after, i))
        .unwrap_or_default();
    Ok(Out::text(format!(
        "Edited {r}: {}. It is {state}. Board at rev {revision}.",
        said.join(", ")
    ))
    .with(json!({ "boardRevision": revision }))
    .touch(b.id, Some(item.id.clone()), "editing"))
}

async fn item_edit(
    app: &AppState,
    caller: &Caller,
    args: &Value,
    params: &Value,
) -> Result<Step, Fail> {
    let board = find_board(&app.db, arg_str(args, "board")?).await?;
    let b = BoardData::load(&app.db, &board).await?;
    let item = b.resolve_item(arg_str(args, "ref")?)?;
    if item.kind == "app" {
        return app_edit(app, caller, args, &b, item).await.map(Step::Done);
    }
    if item.kind != "note" && item.kind != "diagram" {
        return Err(format!(
            "{} is a {}; item_edit changes notes, diagrams and apps.{}",
            item.short_ref(),
            item.kind,
            if item.kind == "checklist" {
                " Use tasks for a checklist."
            } else {
                ""
            }
        ));
    }
    let base = arg_i64(args, "base_rev")
        .ok_or("base_rev is required: the revision item_read showed for this item.")?;
    if base != item.revision {
        return Err(stale_message(app, &b, item, base).await?);
    }
    let old = item.body.clone().unwrap_or_default();
    // Flat `old`/`new`, not a nested object: the eval caught a model sending
    // malformed JSON for the nested form.
    let new = match (
        args.get("old")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty()),
        opt_str(args, "source"),
    ) {
        (Some(from), _) => {
            let to = args
                .get("new")
                .and_then(Value::as_str)
                .ok_or("new is required with old (it may be empty).")?;
            let at = lines_of(&old, from);
            match at.len() {
                0 => {
                    return Err(format!(
                        "old does not occur in {}. item_read it and copy the passage exactly, whitespace included.",
                        item.short_ref()
                    ));
                }
                1 => old.replacen(from, to, 1),
                n => {
                    return Err(format!(
                        "old occurs {n} times in {} (lines {}); nothing was changed. Give a longer passage that occurs once.",
                        item.short_ref(),
                        at.iter()
                            .map(usize::to_string)
                            .collect::<Vec<_>>()
                            .join(", ")
                    ));
                }
            }
        }
        (None, Some(source)) => source.to_string(),
        (None, None) => {
            return Err(
                "Give either old and new (one exact passage) or source (the whole text).".into(),
            );
        }
    };
    if new == old {
        return Ok(Step::Done(Out::text(format!(
            "{} already says that; nothing changed.",
            item.short_ref()
        ))));
    }
    let changed = {
        let (o, n): (Vec<&str>, Vec<&str>) = (old.lines().collect(), new.lines().collect());
        let same = o.iter().zip(&n).take_while(|(a, b)| a == b).count();
        let tail = o
            .iter()
            .rev()
            .zip(n.iter().rev())
            .take_while(|(a, b)| a == b)
            .count()
            .min(o.len().min(n.len()) - same);
        n.len()
            .saturating_sub(same + tail)
            .max(o.len().saturating_sub(same + tail))
    };
    // Checked after base_rev, so a yes always answers for the text it was asked about.
    let confirmed = if item.kind == "note" {
        match gate(
            caller,
            params,
            guard(
                status_of(&old).as_ref(),
                status_of(&new).as_ref(),
                Write::Edit,
            ),
            &format!("{} \"{}\"", item.short_ref(), b.title_of(item)),
            &format!(
                ", {changed} line{} changed",
                if changed == 1 { "" } else { "s" }
            ),
        )? {
            Gate::Go { confirmed } => confirmed,
            Gate::Stop(step) => return Ok(step),
        }
    } else {
        false
    };
    let item_id = Uuid::parse_str(&item.id).unwrap();
    let op = Op::ItemSource {
        item_id,
        source: new.clone(),
        base_revision: Some(base),
    };
    let revision = match commit(app, caller, b.id, vec![op]).await {
        Ok(r) => r,
        Err(e) if e.contains("changed since this edit began") => {
            let now = reload(app, &b).await?;
            let i = now
                .item(&item.id)
                .ok_or("The item was deleted meanwhile.")?;
            return Err(stale_message(app, &now, i, base).await?);
        }
        Err(e) => return Err(e),
    };
    let after = reload(app, &b).await?;
    let made = after
        .item(&item.id)
        .ok_or("The item was deleted meanwhile.")?;
    let mut text = format!(
        "Edited {}: {changed} line{} changed; it is now rev {}.",
        made.short_ref(),
        if changed == 1 { "" } else { "s" },
        made.revision
    );
    text.push_str(&confirmed_by(caller, confirmed));
    for line in diagram_effect(&b, &after, &item.id) {
        text.push_str(&format!("\n{line}"));
    }
    Ok(Step::Done(Out::text(text).with(json!({ "ref": made.short_ref(), "revision": made.revision, "boardRevision": revision })).touch(b.id, Some(item.id.clone()), "editing")))
}

fn task_id(r: &str) -> &str {
    r.rsplit('/').next().unwrap_or(r).trim()
}

async fn tasks(app: &AppState, caller: &Caller, args: &Value) -> Result<Out, Fail> {
    let board = find_board(&app.db, arg_str(args, "board")?).await?;
    let b = BoardData::load(&app.db, &board).await?;
    let item = b.resolve_item(arg_str(args, "ref")?)?;
    let list = b.checklist(item)?;
    let item_id = Uuid::parse_str(&item.id).unwrap();
    let r = item.short_ref();
    let exists = |id: &str| list.tasks.iter().any(|t| t.id == id);
    let known = || {
        list.tasks
            .iter()
            .map(|t| t.id.clone())
            .collect::<Vec<_>>()
            .join(", ")
    };
    let mut ops = vec![];
    let mut said = vec![];
    if let Some(title) = opt_str(args, "title") {
        ops.push(Op::ChecklistTitle {
            item_id,
            title: title.into(),
        });
        said.push(format!("retitled to \"{title}\""));
    }
    for s in args
        .get("set")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let id = task_id(arg_str(s, "task")?);
        if !exists(id) {
            return Err(format!(
                "{r} has no task {id}; its tasks are {}. Nothing was changed.",
                known()
            ));
        }
        let state = opt_str(s, "state").map(str::to_string);
        if let Some(st) = &state
            && !TASK_STATES.contains(&st.as_str())
        {
            return Err(format!(
                "Task state '{st}' is not one of {}. Nothing was changed.",
                TASK_STATES.join(", ")
            ));
        }
        let text = opt_str(s, "text").map(str::to_string);
        if state.is_none() && text.is_none() {
            return Err(format!("set {id}: give a state, a text or both."));
        }
        said.push(format!(
            "{r}/{id} → {}",
            [state.clone(), text.clone().map(|t| format!("\"{t}\""))]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join(", ")
        ));
        ops.push(Op::TaskSet {
            item_id,
            task_id: id.into(),
            text,
            state,
            by: None,
            by_agent: None,
            by_app: None,
            at: None,
        });
    }
    // New ids follow the board's own rule: `t` and one past the highest number.
    // Adds go before removes, and each position is taken from the list as the
    // adds before it left it, which is how the server applies them in order.
    let mut order: Vec<String> = list.tasks.iter().map(|t| t.id.clone()).collect();
    let mut next = list
        .tasks
        .iter()
        .filter_map(|t| t.id.strip_prefix('t').and_then(|n| n.parse::<u32>().ok()))
        .max()
        .unwrap_or(0);
    for a in args
        .get("add")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let text = arg_str(a, "text")?;
        let state = opt_str(a, "state").unwrap_or("todo");
        if !TASK_STATES.contains(&state) {
            return Err(format!(
                "Task state '{state}' is not one of {}.",
                TASK_STATES.join(", ")
            ));
        }
        next += 1;
        let id = format!("t{next}");
        let index = match opt_str(a, "after") {
            Some(after) => {
                let after = task_id(after);
                let at = order.iter().position(|t| t == after).ok_or_else(|| {
                    format!(
                        "{r} has no task {after} to add after; its tasks are {}.",
                        known()
                    )
                })? + 1;
                order.insert(at, id.clone());
                Some(at)
            }
            None => {
                order.push(id.clone());
                None
            }
        };
        said.push(format!("added {r}/{id} \"{text}\""));
        ops.push(Op::TaskAdd {
            item_id,
            task: Task {
                id,
                text: text.into(),
                state: state.into(),
                by: None,
                by_agent: None,
                by_app: None,
                at: None,
            },
            index,
        });
    }
    // Moves go after adds, so a task just added can be placed; each position is
    // taken from the list as the changes before it left it.
    for m in args
        .get("move")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let id = task_id(arg_str(m, "task")?).to_string();
        let Some(from) = order.iter().position(|t| *t == id) else {
            return Err(format!(
                "{r} has no task {id}; its tasks are {}. Nothing was changed.",
                known()
            ));
        };
        order.remove(from);
        let after = opt_str(m, "after").map(task_id).unwrap_or("");
        let index = if after.is_empty() {
            0
        } else {
            order.iter().position(|t| t == after).ok_or_else(|| {
                format!(
                    "{r} has no other task {after} to move {id} after; its tasks are {}.",
                    known()
                )
            })? + 1
        };
        order.insert(index, id.clone());
        said.push(if index == 0 {
            format!("moved {r}/{id} to the top")
        } else {
            format!("moved {r}/{id} after {after}")
        });
        ops.push(Op::TaskMove {
            item_id,
            task_id: id,
            index,
        });
    }
    for rm in args
        .get("remove")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let id = task_id(rm.as_str().unwrap_or(""));
        if !exists(id) {
            return Err(format!(
                "{r} has no task {id}; its tasks are {}. Nothing was changed.",
                known()
            ));
        }
        said.push(format!("removed {r}/{id}"));
        ops.push(Op::TaskRemove {
            item_id,
            task_id: id.into(),
        });
    }
    if ops.is_empty() {
        return Err("Nothing to do: give add, set, move, remove or title.".into());
    }
    let revision = commit(app, caller, b.id, ops).await?;
    let after = reload(app, &b).await?;
    let now = after.checklist(
        after
            .item(&item.id)
            .ok_or("The checklist was deleted meanwhile.")?,
    )?;
    let done = now.tasks.iter().filter(|t| t.state == "done").count();
    let text = format!(
        "{}.\n{r} is now {done}/{} done; board at rev {revision}.",
        said.join("; "),
        now.tasks.len()
    );
    Ok(Out::text(text)
        .with(json!({ "ref": r, "boardRevision": revision }))
        .touch(b.id, Some(item.id.clone()), "editing"))
}

async fn link(app: &AppState, caller: &Caller, args: &Value) -> Result<Out, Fail> {
    let board = find_board(&app.db, arg_str(args, "board")?).await?;
    let b = BoardData::load(&app.db, &board).await?;
    let (from, from_el) = b.resolve_anchor(arg_str(args, "from")?, true)?;
    let (to, to_el) = b.resolve_anchor(arg_str(args, "to")?, true)?;
    let ty = link_type(args, "type")?;
    let view = opt_str(args, "view").map(String::from);
    let path = opt_str(args, "path")
        .filter(|p| !p.is_empty())
        .map(String::from);
    let name = opt_str(args, "name")
        .filter(|n| !n.is_empty())
        .map(String::from);
    if ty != "feeds" && (path.is_some() || name.is_some()) {
        return Err("path and name belong to a feeds link: which field of the view the app reads, and under what name.".into());
    }
    if from.id == to.id && from_el == to_el {
        return Err("A link needs two different ends.".into());
    }
    if ty == "feeds" && view.is_none() {
        return Err(format!(
            "A feeds link carries one of {}'s views: {}. Pass view.",
            b.ref_of(&from.id),
            crate::views::offered(&from.kind).join(", ")
        ));
    }
    let existing = b.links.iter().find(|l| {
        l.from_item == from.id
            && l.to_item == to.id
            && l.from_element == from_el
            && l.to_element == to_el
    });
    let label = format!(
        "{}{}{} {ty} {}{}",
        b.anchor_text(&from.id, from_el.as_deref()),
        view.as_deref().map(|v| format!(".{v}")).unwrap_or_default(),
        path.as_deref().map(|p| format!(".{p}")).unwrap_or_default(),
        b.anchor_text(&to.id, to_el.as_deref()),
        name.as_deref()
            .map(|n| format!(" as {n}"))
            .unwrap_or_default(),
    );
    let (op, said) = match existing {
        Some(l) if l.link_type == ty && l.view == view && l.path == path && l.name == name => {
            return Ok(Out::text(format!(
                "{label} already exists; nothing changed."
            )));
        }
        Some(l) => (
            Op::LinkSet {
                link_id: Uuid::parse_str(&l.id).unwrap(),
                link_type: ty.clone(),
                view: view.clone(),
                // On a feeds link, an empty string clears what it had.
                path: (ty == "feeds").then(|| path.clone().unwrap_or_default()),
                name: (ty == "feeds").then(|| name.clone().unwrap_or_default()),
            },
            format!("Changed the link from {} to {ty}: {label}.", link_word(l)),
        ),
        None => (
            Op::LinkAdd {
                link_id: Uuid::now_v7(),
                from: anchor(from, from_el.clone()),
                to: anchor(to, to_el.clone()),
                link_type: ty.clone(),
                view: view.clone(),
                path: path.clone(),
                name: name.clone(),
                by: None,
                by_agent: None,
                at: None,
            },
            format!("Linked {label}."),
        ),
    };
    let revision = commit(app, caller, b.id, vec![op]).await?;
    Ok(Out::text(format!("{said} Board at rev {revision}."))
        .with(json!({ "boardRevision": revision }))
        .touch(b.id, Some(from.id.clone()), "editing"))
}

// --- running an app (agents/apps) ----------------------------------------------

/// How long `app_run` waits for the view running the app to report back.
const RUN_WAIT_MS: u64 = 30_000;

pub async fn app_run(app: &AppState, caller: &Caller, args: &Value) -> Result<Out, Fail> {
    let board = find_board(&app.db, arg_str(args, "board")?).await?;
    let b = BoardData::load(&app.db, &board).await?;
    let item = b.resolve_item(arg_str(args, "ref")?)?;
    let r = item.short_ref();
    if item.kind != "app" {
        return Err(format!("{r} is a {}; only an app runs.", item.kind));
    }
    let id = Uuid::parse_str(&item.id).unwrap();
    // Apps it reads from that have yet to catch up run on their own (or not,
    // when manual): wait for them, so this run reads their new outputs.
    let started = std::time::Instant::now();
    loop {
        let pending = crate::apps::pending_upstream(&app.db, &b.id, &id)
            .await
            .map_err(db_fail)?;
        // With nobody to run them, waiting would change nothing.
        if pending.is_empty() || !app.rooms.can_run(&b.id, id) {
            break;
        }
        let wait = crate::apps::UPSTREAM_WAIT_MS.load(std::sync::atomic::Ordering::Relaxed);
        if started.elapsed().as_millis() as u64 > wait {
            let refs: Vec<String> = pending
                .iter()
                .filter_map(|p| b.item(p).map(|i| i.short_ref()))
                .collect();
            return Ok(Out::text(format!(
                "waiting: {r} reads {}, which has not caught up with what it reads after {} s (it may be manual, or nobody has the board open). app_run it first, then {r}. Nothing changed.",
                refs.join(", "),
                wait / 1000
            ))
            .with(json!({ "status": "waiting", "upstream": refs })));
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    let (stamps, fresh) = crate::apps::run_state(&app.db, &b.id, &id)
        .await
        .map_err(db_fail)?
        .ok_or("The app is gone.")?;
    let report = |b: &BoardData, head: String, status: &str| -> Out {
        let o = b.outputs.get(&item.id);
        let text = match o {
            // A failed run has no values; and its own output moved the app's rev.
            Some(o) if o.status == "error" => format!(
                "{head} Output v{} · error: {}\n{}{r} is now at rev {}.",
                o.version,
                o.error.as_deref().unwrap_or_default(),
                if crate::apps::is_lang(&crate::apps::AppBody::parse(item.body.as_deref()).html) {
                    "app_guide has the whole language. "
                } else {
                    ""
                },
                b.item(&item.id).map_or(item.revision, |i| i.revision),
            ),
            Some(o) => format!(
                "{head} Output v{} · {}: {}",
                o.version,
                o.status,
                crate::agent::read::output_values(o, 16)
            ),
            None => head,
        };
        Out::text(text)
            .with(json!({ "status": status, "output": o.map(|o| o.to_json()) }))
            .touch(b.id, Some(item.id.clone()), "editing")
    };
    if fresh {
        return Ok(report(
            &b,
            format!("{r} is up to date: nothing it reads changed since its last run."),
            "fresh",
        ));
    }
    let apps_on = crate::auth::canvas_apps_on(&app.db, &caller.user.id).await;
    let needs_viewer = || {
        Out::text(if !apps_on {
            format!(
                "needs_viewer: Canvas apps is off for your person, so {r} cannot run. Ask them to turn it on (Settings → Labs → Canvas apps) and have the board open, then call app_run again. Nothing changed."
            )
        } else if app.rooms.open(&b.id) {
            format!(
                "needs_viewer: the board is open, but {r} cannot run there: the page has not caught up with Canvas apps being on (a reload does it), or, for an HTML app, this server has no page sandbox. Nothing changed."
            )
        } else {
            format!(
                "needs_viewer: nobody has this board open, so {r} cannot run. An app runs in a person's client: ask your person to open the board, then call app_run again. Nothing changed."
            )
        })
        .with(json!({ "status": "needs_viewer" }))
    };
    // A tool-backed app runs on the server: it needs nobody's client.
    let server = crate::mcp::tool_backed(&app.db, &b.id, &id).await.is_some();
    if !server && !app.rooms.can_run(&b.id, id) {
        return Ok(needs_viewer());
    }
    let before = b.outputs.get(&item.id).map_or(0, |o| o.version);
    let actor = caller.actor();
    let credit = (actor.user_id, actor.agent);
    let grant = match crate::mcp::grant(app, &b.id, id, credit.clone(), None, stamps.clone()).await
    {
        Some(g) => g,
        None => app.rooms.request_run_for(&b.id, id, credit, stamps),
    };
    let busy = match grant {
        crate::realtime::RunGrant::NoViewer => return Ok(needs_viewer()),
        crate::realtime::RunGrant::Busy(_) => true,
        crate::realtime::RunGrant::Leased(_) => false,
    };
    let started = std::time::Instant::now();
    loop {
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        let version: i64 = sqlx::query_scalar(
            "SELECT coalesce(max(version), 0) FROM app_output WHERE item_id = ?",
        )
        .bind(&item.id)
        .fetch_one(&app.db)
        .await
        .map_err(db_fail)?;
        if version > before {
            let after = reload(app, &b).await?;
            let errored = after
                .outputs
                .get(&item.id)
                .is_some_and(|o| o.status == "error");
            let head = format!(
                "Ran {r}{}.",
                if busy {
                    " (a run already under way finished)"
                } else {
                    ""
                }
            );
            return Ok(report(&after, head, if errored { "error" } else { "ok" }));
        }
        if !app.rooms.running(&b.id, id) {
            return Ok(Out::text(format!(
                "superseded: {r}'s run ended without an output, because what it reads changed during the run or its view closed. Read the board and run it again."
            ))
            .with(json!({ "status": "superseded" })));
        }
        if started.elapsed().as_millis() as u64 > RUN_WAIT_MS {
            return Ok(Out::text(format!(
                "{r} is still running after {} s. Its output lands on the board when it is done; read {r} later.",
                RUN_WAIT_MS / 1000
            ))
            .with(json!({ "status": "running" })));
        }
    }
}

/// `describes`, or `feeds (frontmatter)`.
fn link_word(l: &crate::boards::LinkRow) -> String {
    match &l.view {
        Some(v) => format!("{} ({v})", l.link_type),
        None => l.link_type.clone(),
    }
}

async fn unlink(app: &AppState, caller: &Caller, args: &Value) -> Result<Out, Fail> {
    let board = find_board(&app.db, arg_str(args, "board")?).await?;
    let b = BoardData::load(&app.db, &board).await?;
    let (a, a_el) = b.resolve_anchor(arg_str(args, "from")?, false)?;
    let (z, z_el) = b.resolve_anchor(arg_str(args, "to")?, false)?;
    let end = |item: &str, el: &Option<String>, want: &ItemRow, want_el: &Option<String>| {
        item == want.id && (want_el.is_none() || el == want_el)
    };
    let gone: Vec<_> = b
        .links
        .iter()
        .filter(|l| {
            (end(&l.from_item, &l.from_element, a, &a_el)
                && end(&l.to_item, &l.to_element, z, &z_el))
                || (end(&l.from_item, &l.from_element, z, &z_el)
                    && end(&l.to_item, &l.to_element, a, &a_el))
        })
        .collect();
    if gone.is_empty() {
        let of_a: Vec<String> = b
            .links
            .iter()
            .filter(|l| l.from_item == a.id || l.to_item == a.id)
            .map(|l| {
                format!(
                    "{} {} {}",
                    b.anchor_text(&l.from_item, l.from_element.as_deref()),
                    l.link_type,
                    b.anchor_text(&l.to_item, l.to_element.as_deref())
                )
            })
            .collect();
        return Err(format!(
            "No link joins those two. {}'s links: {}.",
            a.short_ref(),
            if of_a.is_empty() {
                "none".into()
            } else {
                of_a.join("; ")
            }
        ));
    }
    let said: Vec<String> = gone
        .iter()
        .map(|l| {
            format!(
                "{} {} {}",
                b.anchor_text(&l.from_item, l.from_element.as_deref()),
                l.link_type,
                b.anchor_text(&l.to_item, l.to_element.as_deref())
            )
        })
        .collect();
    let ops = gone
        .iter()
        .map(|l| Op::LinkDelete {
            link_id: Uuid::parse_str(&l.id).unwrap(),
        })
        .collect();
    let revision = commit(app, caller, b.id, ops).await?;
    Ok(Out::text(format!(
        "Removed {}. Board at rev {revision}.",
        said.join("; ")
    ))
    .with(json!({ "boardRevision": revision }))
    .touch(b.id, Some(a.id.clone()), "editing"))
}

/// What a block must keep clear of because it never moves: collision-off
/// items, and the outlines of collision-off groups, other than `except`.
fn fixed_bodies(b: &BoardData, except: &[&str]) -> Vec<Rect> {
    let pad = crate::collision::GROUP_PAD;
    let mut out: Vec<Rect> = b
        .items
        .iter()
        .filter(|i| !except.contains(&i.id.as_str()) && !b.collides(i))
        .map(Rect::of)
        .collect();
    for g in b.groups.iter().filter(|g| !g.collides) {
        let members: Vec<Rect> = b
            .items
            .iter()
            .filter(|i| {
                i.group_id.as_deref() == Some(g.id.as_str()) && !except.contains(&i.id.as_str())
            })
            .map(Rect::of)
            .collect();
        if let Some(r) = Rect::around(&members) {
            out.push(Rect {
                w: r.w + 2.0 * pad,
                h: r.h + 2.0 * pad,
                ..r
            });
        }
    }
    out
}

/// Transforms that pack `items` into one block (design D6), placed by
/// `near`/`below`/`right_of`/`in` when one is named, else where the items
/// already start. Returns the operations, a description, and the group named
/// by `in`, if any.
async fn packed(
    app: &AppState,
    b: &BoardData,
    items: &[&ItemRow],
    args: &Value,
    how: place::Pack,
) -> Result<(Vec<Op>, String, Option<String>), Fail> {
    let gap = args
        .get("gap")
        .and_then(Value::as_f64)
        .unwrap_or(place::GAP)
        .clamp(0.0, 480.0);
    // In the order the refs were given: where they stand now is often not
    // the order meant, and an agent cannot see it.
    let ordered = items;
    let sizes: Vec<(f64, f64)> = ordered.iter().map(|i| (i.width, i.height)).collect();
    let (offsets, (w, h)) = place::pack(&sizes, how, gap);
    let ids: Vec<&str> = items.iter().map(|i| i.id.as_str()).collect();
    let named = ["near", "below", "right_of", "in"]
        .iter()
        .any(|k| opt_str(args, k).is_some());
    let (block, said, group) = if named {
        let at = whereabouts(app, b, args).await?;
        let l = layout(b, &ids, at.group.as_deref());
        (
            place::place(at.target, at.side, (w, h), &l.obstacles),
            at.said,
            at.group,
        )
    } else {
        let around = Rect::around(&items.iter().map(|i| Rect::of(i)).collect::<Vec<_>>()).unwrap();
        let (left, top) = (place::snap(around.left()), place::snap(around.top()));
        let natural = Rect {
            x: left + w / 2.0,
            y: top + h / 2.0,
            w,
            h,
        };
        // Collision-on neighbours are pushed aside by the board; what never
        // moves has to be kept clear of here, or the block would sit on it.
        let fixed = fixed_bodies(b, &ids);
        if fixed.iter().any(|o| natural.overlaps(o, place::GAP / 2.0)) {
            (
                place::place(natural, Side::Near, (w, h), &fixed),
                "beside where they were".into(),
                None,
            )
        } else {
            (natural, "where they were".into(), None)
        }
    };
    let shape = match how {
        place::Pack::Row => "in a row".to_string(),
        place::Pack::Column => "in a column".to_string(),
        place::Pack::Grid(c) => format!("in a grid of {c} columns"),
    };
    let ops = ordered
        .iter()
        .zip(offsets)
        .map(|(i, (dx, dy))| Op::ItemTransform {
            item_id: Uuid::parse_str(&i.id).unwrap(),
            transform: Transform {
                rotation: i.rotation,
                ..transform(Rect {
                    x: block.left() + dx,
                    y: block.top() + dy,
                    w: i.width,
                    h: i.height,
                })
            },
            crop: None,
            text_scale: None,
            settled: false,
        })
        .collect();
    Ok((ops, format!("laid out {shape} {said}"), group))
}

fn pack_of(args: &Value, n: usize) -> Result<Option<place::Pack>, Fail> {
    let columns = args
        .get("columns")
        .and_then(Value::as_u64)
        .map(|c| c.max(1) as usize);
    Ok(match opt_str(args, "layout") {
        None => None,
        Some("row") => Some(place::Pack::Row),
        Some("column") => Some(place::Pack::Column),
        Some("grid") => Some(place::Pack::Grid(
            columns.unwrap_or_else(|| (n as f64).sqrt().ceil() as usize),
        )),
        Some(other) => return Err(format!("layout is row, column or grid, not '{other}'.")),
    })
}

/// Turns collision on or off for items, when `collides` is given.
fn collision_ops(args: &Value, items: &[&ItemRow], said: &mut Vec<String>) -> Vec<Op> {
    let Some(on) = args.get("collides").and_then(Value::as_bool) else {
        return vec![];
    };
    said.push(format!("collision {}", if on { "on" } else { "off" }));
    items
        .iter()
        .map(|i| Op::ItemCollides {
            item_id: Uuid::parse_str(&i.id).unwrap(),
            collides: on,
        })
        .collect()
}

/// Groups or frames items under a title and packs them together
/// (agents/board-editing), then lets the board push aside what the block
/// now covers.
async fn group_create(app: &AppState, caller: &Caller, args: &Value) -> Result<Out, Fail> {
    let board = find_board(&app.db, arg_str(args, "board")?).await?;
    let b = BoardData::load(&app.db, &board).await?;
    let refs: Vec<&str> = args
        .get("refs")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    if refs.is_empty() {
        return Err("refs is required: the items to group, e.g. [\"i1\", \"i2\", \"n4\"].".into());
    }
    let items: Vec<&ItemRow> = refs
        .iter()
        .map(|r| b.resolve_item(r))
        .collect::<Result<_, _>>()?;
    let ids: Vec<&str> = items.iter().map(|i| i.id.as_str()).collect();
    let mut ops = vec![];
    // Out of any group they were in first, so every client's groups agree.
    let mut left: Vec<String> = vec![];
    let mut old: Vec<&str> = items.iter().filter_map(|i| i.group_id.as_deref()).collect();
    old.sort();
    old.dedup();
    for g in old {
        let gone: Vec<String> = items
            .iter()
            .filter(|i| i.group_id.as_deref() == Some(g))
            .map(|i| i.short_ref())
            .collect();
        if let Some(group) = b.groups.iter().find(|x| x.id == g) {
            left.push(format!("{} left {}", gone.join(", "), group.short_ref()));
        }
        ops.push(Op::GroupMembers {
            group_id: Uuid::parse_str(g).unwrap(),
            member_ids: Some(group_members(&b, g, &[], &ids)),
        });
    }
    let how = pack_of(args, items.len())?.unwrap_or(place::Pack::Grid(
        (items.len() as f64).sqrt().ceil() as usize,
    ));
    let mut args = args.clone();
    args.as_object_mut().map(|o| o.remove("in"));
    let (moves, said, _) = packed(app, &b, &items, &args, how).await?;
    ops.extend(moves);
    let group_id = Uuid::now_v7();
    let title = opt_str(&args, "title").map(str::to_string);
    let frame = args.get("frame").and_then(Value::as_bool).unwrap_or(true);
    ops.push(Op::GroupCreate {
        group_id,
        member_ids: Some(ids.iter().filter_map(|i| Uuid::parse_str(i).ok()).collect()),
        label: title.clone(),
        frame: Some(frame),
        collides: Some(
            args.get("collides")
                .and_then(Value::as_bool)
                .unwrap_or(true),
        ),
        short_ref: None,
    });
    let (revision, pushed) = commit_pushing(app, caller, b.id, ops).await?;
    let after = reload(app, &b).await?;
    let g = after
        .groups
        .iter()
        .find(|g| g.id == group_id.to_string())
        .ok_or("The group was made but could not be read back.")?;
    let names: Vec<String> = items.iter().map(|i| i.short_ref()).collect();
    let mut text = format!(
        "Grouped {} as {}{}{}, {said}.",
        names.join(", "),
        g.short_ref(),
        title.map(|t| format!(" \"{t}\"")).unwrap_or_default(),
        if frame { " (framed)" } else { "" }
    );
    for l in left {
        text.push_str(&format!(" {l}."));
    }
    text.push_str(&moved_aside(&after, &pushed));
    let g_ref = g.short_ref();
    Ok(Out::text(format!("{text} Board at rev {revision}."))
        .with(json!({ "ref": g_ref, "boardRevision": revision }))
        .touch(b.id, items.first().map(|i| i.id.clone()), "editing"))
}

async fn arrange(app: &AppState, caller: &Caller, args: &Value) -> Result<Out, Fail> {
    let board = find_board(&app.db, arg_str(args, "board")?).await?;
    let b = BoardData::load(&app.db, &board).await?;
    let refs: Vec<&str> = args
        .get("refs")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    // The centerpiece (canvas/centerpiece): one item or group, or "" to clear.
    let centerpiece = match args
        .get("centerpiece")
        .and_then(Value::as_str)
        .map(str::trim)
    {
        None => None,
        Some("") => Some(None),
        Some(r) if r.trim().starts_with(['g', 'G']) => {
            Some(Some(format!("group:{}", b.resolve_group(r)?.id)))
        }
        Some(r) => Some(Some(format!("item:{}", b.resolve_item(r)?.id))),
    };
    if refs.is_empty() && centerpiece.is_none() {
        return Err("refs is required: the items to move, e.g. [\"n3\", \"n4\"].".into());
    }
    let items: Vec<&ItemRow> = refs
        .iter()
        .map(|r| b.resolve_item(r))
        .collect::<Result<_, _>>()?;
    let ids: Vec<&str> = items.iter().map(|i| i.id.as_str()).collect();
    let mut ops = vec![];
    let mut said = vec![];
    let mut placed: Vec<String> = vec![];
    if let Some(target) = centerpiece {
        said.push(match &target {
            Some(_) => format!(
                "{} is now the centerpiece: people open the board on it",
                opt_str(args, "centerpiece").unwrap_or("").trim()
            ),
            None => "the board has no centerpiece now".to_string(),
        });
        ops.push(Op::BoardCenterpiece { target });
    }
    ops.extend(collision_ops(args, &items, &mut said));
    if args.get("out_of_group").and_then(Value::as_bool) == Some(true) {
        let mut groups: Vec<&str> = items.iter().filter_map(|i| i.group_id.as_deref()).collect();
        groups.dedup();
        for g in groups {
            ops.push(Op::GroupMembers {
                group_id: Uuid::parse_str(g).unwrap(),
                member_ids: Some(group_members(&b, g, &[], &ids)),
            });
        }
        said.push("taken out of their groups".to_string());
    }
    let named = ["near", "below", "right_of", "in"]
        .iter()
        .any(|k| opt_str(args, k).is_some());
    if let Some(how) = pack_of(args, items.len())? {
        let (moves, what, group) = packed(app, &b, &items, args, how).await?;
        ops.extend(moves);
        if let Some(g) = &group {
            let add: Vec<String> = ids.iter().map(|s| s.to_string()).collect();
            ops.push(Op::GroupMembers {
                group_id: Uuid::parse_str(g).unwrap(),
                member_ids: Some(group_members(&b, g, &add, &ids)),
            });
        }
        said.push(what);
    } else if named {
        let at = whereabouts(app, &b, args).await?;
        let l = layout(&b, &ids, at.group.as_deref());
        let mut taken = l.obstacles.clone();
        let rects: Vec<Rect> = l.items.iter().map(|(r, _)| *r).collect();
        let mut target = at.target;
        for i in &items {
            let ends = link_ends(&b, i);
            let scene = Scene {
                obstacles: &taken,
                items: &rects,
                segments: &l.segments,
                group: None,
            };
            let spot = place::place_linked(
                target,
                if at.side == Side::Near && target != at.target {
                    Side::Below
                } else {
                    at.side
                },
                (i.width, i.height),
                &scene,
                &ends.iter().map(|(e, _)| *e).collect::<Vec<_>>(),
            );
            placed.push(placed_line(&i.short_ref(), &spot, &at, &ends, &l));
            taken.push(spot);
            // The next item goes after this one, so a set stays together.
            if at.side != Side::In {
                target = spot;
            }
            let crop = None;
            ops.push(Op::ItemTransform {
                item_id: Uuid::parse_str(&i.id).unwrap(),
                transform: Transform {
                    rotation: i.rotation,
                    ..transform(spot)
                },
                crop,
                text_scale: None,
                settled: false,
            });
        }
        if let Some(g) = &at.group {
            let add: Vec<String> = ids.iter().map(|s| s.to_string()).collect();
            ops.push(Op::GroupMembers {
                group_id: Uuid::parse_str(g).unwrap(),
                member_ids: Some(group_members(&b, g, &add, &ids)),
            });
        }
        said.push(format!("moved {}", at.said));
    }
    if ops.is_empty() {
        return Err(
            "Say where: near, below, right_of or in, a layout, collides — or out_of_group: true."
                .into(),
        );
    }
    let (revision, pushed) = commit_pushing(app, caller, b.id, ops).await?;
    let names: Vec<String> = items.iter().map(|i| i.short_ref()).collect();
    let mut text = if names.is_empty() {
        format!("{}.", said.join(", "))
    } else {
        format!("{}: {}.", names.join(", "), said.join(", "))
    };
    for p in &placed {
        text.push_str(&format!(" {p}."));
    }
    text.push_str(&moved_aside(&b, &pushed));
    Ok(Out::text(format!("{text} Board at rev {revision}."))
        .with(json!({ "boardRevision": revision }))
        .touch(b.id, items.first().map(|i| i.id.clone()), "editing"))
}

/// A score's change in words: "overlaps 3 → 0, … median link 900 → 420px".
pub fn score_change(a: &crate::tidy::Score, b: &crate::tidy::Score) -> String {
    format!(
        "overlaps {} → {}, links through items {} → {}, link crossings {} → {}, median link {} → {}px",
        a.overlaps,
        b.overlaps,
        a.through_items,
        b.through_items,
        a.crossings,
        b.crossings,
        a.median_link.round(),
        b.median_link.round()
    )
}

/// Rearranges a set of items in one step (canvas/tidy): notes dock beside
/// what they describe, frames pack, nothing overlaps, nothing outside the set
/// moves. The set: `refs`, or the members of `in`, or every item on the board
/// that has collision on (what the board may move: an agent's own, and what
/// people chose to let move).
async fn tidy(app: &AppState, caller: &Caller, args: &Value) -> Result<Out, Fail> {
    let board = find_board(&app.db, arg_str(args, "board")?).await?;
    let b = BoardData::load(&app.db, &board).await?;
    let refs: Vec<&str> = args
        .get("refs")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let (scope, what): (std::collections::HashSet<String>, String) = if !refs.is_empty() {
        let items: Vec<&ItemRow> = refs
            .iter()
            .map(|r| b.resolve_item(r))
            .collect::<Result<_, _>>()?;
        (
            items.iter().map(|i| i.id.clone()).collect(),
            format!("{} items", items.len()),
        )
    } else if let Some(g) = opt_str(args, "in") {
        let g = b.resolve_group(g)?;
        (
            b.items
                .iter()
                .filter(|i| i.group_id.as_deref() == Some(g.id.as_str()))
                .map(|i| i.id.clone())
                .collect(),
            format!("{}'s members", g.short_ref()),
        )
    } else {
        (
            b.items
                .iter()
                .filter(|i| b.collides(i))
                .map(|i| i.id.clone())
                .collect(),
            "every item with collision on".into(),
        )
    };
    if scope.len() < 2 {
        return Err(format!(
            "Nothing to tidy: {what} is fewer than two items. Name them with refs, or a frame with in."
        ));
    }
    let plan = crate::tidy::tidy(&b.items, &b.links, &scope);
    let refs_of = |id: &str| b.item(id).map(|i| i.short_ref()).unwrap_or_default();
    let mut said = format!(
        "{} {} ({} moved): {}.",
        if args.get("dry_run").and_then(Value::as_bool) == Some(true) {
            "Would tidy"
        } else {
            "Tidied"
        },
        what,
        plan.moves.len(),
        score_change(&plan.before, &plan.after)
    );
    if !plan.docked.is_empty() {
        let mut hosts: Vec<(String, Vec<String>)> = vec![];
        for (s, h) in &plan.docked {
            match hosts.iter_mut().find(|x| x.0 == *h) {
                Some(x) => x.1.push(refs_of(s)),
                None => hosts.push((h.clone(), vec![refs_of(s)])),
            }
        }
        let parts: Vec<String> = hosts
            .iter()
            .map(|(h, s)| format!("{} beside {}", s.join(", "), refs_of(h)))
            .collect();
        said.push_str(&format!(" Docked {}.", parts.join("; ")));
    }
    if args.get("dry_run").and_then(Value::as_bool) == Some(true) || plan.moves.is_empty() {
        if plan.moves.is_empty() {
            said.push_str(" Nothing needed to move.");
        }
        return Ok(Out::text(said).touch(b.id, None, "reading"));
    }
    let ops: Vec<Op> = plan
        .moves
        .iter()
        .filter_map(|(id, r)| {
            let i = b.item(id)?;
            Some(Op::ItemTransform {
                item_id: Uuid::parse_str(id).ok()?,
                transform: Transform {
                    rotation: i.rotation,
                    ..transform(*r)
                },
                crop: None,
                text_scale: None,
                settled: false,
            })
        })
        .collect();
    let (revision, pushed) = commit_pushing(app, caller, b.id, ops).await?;
    said.push_str(&moved_aside(&b, &pushed));
    Ok(Out::text(format!("{said} Board at rev {revision}."))
        .with(json!({ "boardRevision": revision }))
        .touch(b.id, None, "editing"))
}

async fn item_delete(
    app: &AppState,
    caller: &Caller,
    args: &Value,
    params: &Value,
) -> Result<Step, Fail> {
    let board = find_board(&app.db, arg_str(args, "board")?).await?;
    let b = BoardData::load(&app.db, &board).await?;
    let item = b.resolve_item(arg_str(args, "ref")?)?;
    let confirmed = match gate(
        caller,
        params,
        guard(b.status_of(item).as_ref(), None, Write::Delete),
        &format!("{} \"{}\"", item.short_ref(), b.title_of(item)),
        "",
    )? {
        Gate::Go { confirmed } => confirmed,
        Gate::Stop(step) => return Ok(step),
    };
    let links: Vec<_> = b
        .links
        .iter()
        .filter(|l| l.from_item == item.id || l.to_item == item.id)
        .collect();
    let said: Vec<String> = links
        .iter()
        .map(|l| {
            format!(
                "{} {} {}",
                b.anchor_text(&l.from_item, l.from_element.as_deref()),
                l.link_type,
                b.anchor_text(&l.to_item, l.to_element.as_deref())
            )
        })
        .collect();
    // Links first, then the item: the same batch a person's delete sends.
    let mut ops: Vec<Op> = links
        .iter()
        .map(|l| Op::LinkDelete {
            link_id: Uuid::parse_str(&l.id).unwrap(),
        })
        .collect();
    ops.push(Op::ItemDelete {
        item_id: Uuid::parse_str(&item.id).unwrap(),
    });
    let revision = commit(app, caller, b.id, ops).await?;
    let mut text = format!(
        "Deleted {} ({} \"{}\")",
        item.short_ref(),
        b.kind_of(item),
        b.title_of(item)
    );
    text.push_str(&if said.is_empty() {
        " and no links".into()
    } else {
        format!(
            " and its link{}: {}",
            if said.len() == 1 { "" } else { "s" },
            said.join("; ")
        )
    });
    text.push_str(&format!(". Board at rev {revision}."));
    text.push_str(&confirmed_by(caller, confirmed));
    if let Some(body) = item.body.as_deref().filter(|_| item.kind != "image") {
        text.push_str(&format!(
            "\nIts content, should it need recreating:\n```\n{body}\n```"
        ));
    }
    Ok(Step::Done(
        Out::text(text).with(json!({ "boardRevision": revision })),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn st(src: &str) -> Option<Status> {
        status_of(src)
    }

    #[test]
    fn the_guard_lets_proposals_through_and_stops_what_settles() {
        let accepted = st("# ADR-2\nStatus: Accepted");
        let proposed = st("# ADR-6\nStatus: Proposed");
        let open = st("# Q-2\nStatus: open");
        let free = |b: &Option<Status>, a: &Option<Status>, w| {
            guard(b.as_ref(), a.as_ref(), w) == Guard::Free
        };
        // Edit an accepted decision, even leaving it accepted.
        assert!(!free(&accepted, &accepted, Write::Edit));
        // Write a proposal; a plain note.
        assert!(free(&None, &proposed, Write::Create));
        assert!(free(&None, &None, Write::Create));
        // Add findings to an open question.
        assert!(free(&open, &open, Write::Edit));
        // Close a question, or call it something the board does not know.
        assert!(!free(&open, &st("# Q-2\nStatus: Answered"), Write::Edit));
        assert!(!free(&open, &st("# Q-2\nStatus: RESOLVED"), Write::Edit));
        // Remove a status.
        assert!(!free(&open, &None, Write::Edit));
        // Create an accepted decision.
        assert!(!free(&None, &accepted, Write::Create));
        // Delete: accepted and open ask; a proposal or plain note does not.
        assert!(!free(&accepted, &None, Write::Delete));
        assert!(!free(&open, &None, Write::Delete));
        assert!(free(&proposed, &None, Write::Delete));
        assert!(free(&None, &None, Write::Delete));
        // Editing a proposal's text, or reopening into proposed, is free.
        assert!(free(
            &proposed,
            &st("# ADR-6 more\nStatus: Proposed"),
            Write::Edit
        ));
        assert!(
            !free(&accepted, &proposed, Write::Edit),
            "accepted is always guarded"
        );
        assert_eq!(
            guard(
                open.as_ref(),
                st("# Q\nStatus: answered").as_ref(),
                Write::Edit
            ),
            Guard::Confirm(
                "change a note's status from question · open to question · answered".into()
            )
        );
    }
}
