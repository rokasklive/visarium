//! Tidying part of a board (canvas/tidy): one deterministic pass that moves a
//! set of items into a readable arrangement and says how much better it is.
//!
//! 1. **Dock.** A short note that describes or comments on something in the
//!    set, in the same frame, becomes a margin note beside the element it
//!    names; a checklist that implements something sits below it. At most
//!    [`MAX_DOCKED`] per host: past that the host is a hub, and its notes are
//!    arranged like everything else.
//! 2. **Pack.** A frame whose members are all in the set packs its blocks into
//!    columns, in reading order.
//! 3. **Place.** Frames and loose blocks keep near where they were, pulled
//!    toward what they link to, pushed apart until nothing overlaps.
//! 4. **Settle.** The arrangement keeps the set's top left, and keeps clear of
//!    everything outside the set, which never moves.
//!
//! A pure function of the board: same board and set, same answer. Measured by
//! [`score`], the same way before and after, so a caller can say what changed
//! or decline a tidy that does not help.

use std::collections::{HashMap, HashSet};

use serde::Serialize;

use crate::agent::place::{self, GAP, Rect, Side};
use crate::boards::{ItemRow, LinkRow};

/// More margin notes than this, and a host is a hub: its notes stay loose.
pub const MAX_DOCKED: usize = 4;
/// A note with more links than this is a topic of its own, not a margin note.
const MAX_SATELLITE_LINKS: usize = 3;
const ROUNDS: usize = 80;
const SEPARATE_PASSES: usize = 400;

/// How readable a board's layout is: lower is better on every count.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Score {
    /// Pairs of items that overlap.
    pub overlaps: usize,
    /// Links whose line runs through an item that is not one of its ends.
    pub through_items: usize,
    /// Pairs of links whose lines cross.
    pub crossings: usize,
    /// The median link's length, world units.
    pub median_link: f64,
}

/// What a tidy would do: where each moved item goes (centre and size, as the
/// schema stores them), notes docked beside their hosts, and the score before
/// and after.
pub struct Plan {
    pub moves: Vec<(String, Rect)>,
    pub docked: Vec<(String, String)>,
    pub before: Score,
    pub after: Score,
}

/// One item as the tidy sees it: its box, and its links' anchors as offsets
/// from its centre, so they follow it when it moves.
struct Node<'a> {
    item: &'a ItemRow,
    rect: Rect,
}

fn anchor_at(i: &ItemRow, element: Option<&str>, centre: (f64, f64)) -> Rect {
    let a = place::anchor_box(i, element);
    Rect {
        x: a.x - i.x + centre.0,
        y: a.y - i.y + centre.1,
        ..a
    }
}

/// The layout's score with items at `at` (id → centre), elsewhere where they are.
///
/// ponytail: overlaps and crossings are pairwise, O(n²) and O(links²); fine
/// for hundreds, use the spatial index past a few thousand.
pub fn score(items: &[ItemRow], links: &[LinkRow], at: &HashMap<String, (f64, f64)>) -> Score {
    let centre = |i: &ItemRow| at.get(&i.id).copied().unwrap_or((i.x, i.y));
    let rects: Vec<Rect> = items
        .iter()
        .map(|i| {
            let (x, y) = centre(i);
            Rect {
                x,
                y,
                ..Rect::of(i)
            }
        })
        .collect();
    let mut overlaps = 0;
    for a in 0..rects.len() {
        for b in a + 1..rects.len() {
            overlaps += usize::from(rects[a].overlaps(&rects[b], 0.0));
        }
    }
    let index: HashMap<&str, usize> = items
        .iter()
        .enumerate()
        .map(|(n, i)| (i.id.as_str(), n))
        .collect();
    let mut segments = vec![];
    let mut through = 0;
    for l in links {
        let (Some(&f), Some(&t)) = (
            index.get(l.from_item.as_str()),
            index.get(l.to_item.as_str()),
        ) else {
            continue;
        };
        let s = place::segment(
            &anchor_at(&items[f], l.from_element.as_deref(), centre(&items[f])),
            &anchor_at(&items[t], l.to_element.as_deref(), centre(&items[t])),
        );
        through += usize::from(
            rects
                .iter()
                .enumerate()
                .any(|(n, r)| n != f && n != t && place::hits(&s, r)),
        );
        segments.push(s);
    }
    let mut crossings = 0;
    for a in 0..segments.len() {
        for b in a + 1..segments.len() {
            crossings += usize::from(place::crosses(&segments[a], &segments[b]));
        }
    }
    let mut lengths: Vec<f64> = segments.iter().map(place::length).collect();
    lengths.sort_by(f64::total_cmp);
    Score {
        overlaps,
        through_items: through,
        crossings,
        median_link: lengths.get(lengths.len() / 2).copied().unwrap_or(0.0),
    }
}

/// Top, then left: the order people read a board in.
fn reading(a: &Rect, b: &Rect) -> std::cmp::Ordering {
    place::snap(a.top())
        .total_cmp(&place::snap(b.top()))
        .then(a.left().total_cmp(&b.left()))
}

/// A host with its docked notes, positions relative to the block's top left.
struct Block {
    host: usize,
    w: f64,
    h: f64,
    /// Node index → top-left offset within the block.
    local: Vec<(usize, f64, f64)>,
}

/// Plans a tidy of `scope` (item ids); everything else stays where it is.
pub fn tidy(items: &[ItemRow], links: &[LinkRow], scope: &HashSet<String>) -> Plan {
    let before = score(items, links, &HashMap::new());
    let nodes: Vec<Node> = items
        .iter()
        .filter(|i| scope.contains(&i.id))
        .map(|i| Node {
            item: i,
            rect: Rect::of(i),
        })
        .collect();
    let at: HashMap<&str, usize> = nodes
        .iter()
        .enumerate()
        .map(|(n, x)| (x.item.id.as_str(), n))
        .collect();
    if nodes.len() < 2 {
        return Plan {
            moves: vec![],
            docked: vec![],
            before,
            after: before,
        };
    }

    // 1. Dock.
    let mut degree: HashMap<&str, usize> = HashMap::new();
    for l in links {
        *degree.entry(&l.from_item).or_default() += 1;
        *degree.entry(&l.to_item).or_default() += 1;
    }
    let mut order: Vec<usize> = (0..nodes.len()).collect();
    order.sort_by(|a, b| reading(&nodes[*a].rect, &nodes[*b].rect));
    // Satellite → (host, the link's element on the host, below rather than beside).
    let mut sat: HashMap<usize, (usize, Option<&str>, bool)> = HashMap::new();
    for &n in &order {
        let i = nodes[n].item;
        let below = match i.kind.as_str() {
            "note" => false,
            "checklist" => true,
            _ => continue,
        };
        if degree.get(i.id.as_str()).copied().unwrap_or(0)
            > MAX_SATELLITE_LINKS + usize::from(below)
        {
            continue;
        }
        let wanted: &[&str] = if below {
            &["implements"]
        } else {
            &["describes", "comments"]
        };
        let host = links
            .iter()
            .filter(|l| l.from_item == i.id && wanted.contains(&l.link_type.as_str()))
            .filter_map(|l| Some((*at.get(l.to_item.as_str())?, l.to_element.as_deref())))
            .filter(|(h, _)| *h != n && nodes[*h].item.group_id == i.group_id)
            .max_by(|(a, _), (b, _)| {
                let d = |h: &usize| degree.get(nodes[*h].item.id.as_str()).copied().unwrap_or(0);
                d(a).cmp(&d(b))
                    .then(nodes[*b].item.id.cmp(&nodes[*a].item.id))
            });
        if let Some((h, element)) = host {
            sat.insert(n, (h, element, below));
        }
    }
    // A host never docks; a satellite whose host docked stays loose.
    let docked_hosts: HashSet<usize> = sat.keys().copied().collect();
    sat.retain(|_, (h, _, _)| !docked_hosts.contains(h));
    let mut per: HashMap<usize, usize> = HashMap::new();
    for &n in &order {
        if let Some((h, _, _)) = sat.get(&n).copied() {
            let k = per.entry(h).or_default();
            *k += 1;
            if *k > MAX_DOCKED {
                sat.remove(&n);
            }
        }
    }

    let mut blocks: Vec<Block> = vec![];
    for &h in order.iter().filter(|n| !sat.contains_key(n)) {
        let host = &nodes[h];
        let mine: Vec<(usize, Option<&str>, bool)> = order
            .iter()
            .filter_map(|n| match sat.get(n) {
                Some((x, e, b)) if *x == h => Some((*n, *e, *b)),
                _ => None,
            })
            .collect();
        // Level with what each note names: its anchor's middle, from the host's top.
        let level = |e: Option<&str>| match e {
            Some(_) => {
                let a = place::anchor_box(host.item, e);
                a.y - host.rect.top()
            }
            None => 0.0,
        };
        let mut margin: Vec<(usize, f64)> = mine
            .iter()
            .filter(|m| !m.2)
            .map(|m| (m.0, level(m.1)))
            .collect();
        margin.sort_by(|a, b| a.1.total_cmp(&b.1));
        // Right margin first; the left takes what would make the right the longer.
        let (mut right, mut left) = (vec![], vec![]);
        let (mut rh, mut lh) = (0.0, 0.0);
        for (n, y) in margin {
            let h = nodes[n].rect.h + GAP;
            if rh <= lh {
                right.push((n, y));
                rh += h;
            } else {
                left.push((n, y));
                lh += h;
            }
        }
        let lw = left
            .iter()
            .map(|(n, _)| nodes[*n].rect.w)
            .fold(0.0, f64::max);
        let hx = if left.is_empty() { 0.0 } else { lw + GAP };
        let mut local = vec![(h, hx, 0.0)];
        for (col, x_of) in [(&right, true), (&left, false)] {
            let mut y = f64::NEG_INFINITY;
            for &(n, level) in col {
                let r = nodes[n].rect;
                y = y.max(level - r.h / 2.0);
                let x = if x_of {
                    hx + host.rect.w + GAP
                } else {
                    lw - r.w
                };
                local.push((n, x, y));
                y += r.h + GAP;
            }
        }
        let bottom = local
            .iter()
            .map(|(n, _, y)| y + nodes[*n].rect.h)
            .fold(host.rect.h, f64::max);
        let mut bx = hx;
        for m in mine.iter().filter(|m| m.2) {
            local.push((m.0, bx, bottom + GAP));
            bx += nodes[m.0].rect.w + GAP;
        }
        let top = local.iter().map(|l| l.2).fold(0.0, f64::min);
        for l in &mut local {
            l.2 -= top;
        }
        let w = local
            .iter()
            .map(|(n, x, _)| x + nodes[*n].rect.w)
            .fold(0.0, f64::max);
        let tall = local
            .iter()
            .map(|(n, _, y)| y + nodes[*n].rect.h)
            .fold(0.0, f64::max);
        blocks.push(Block {
            host: h,
            w,
            h: tall,
            local,
        });
    }

    // 2. Pack: a frame entirely in the set is one unit; any other block is its own.
    let whole_groups: HashSet<&str> = items
        .iter()
        .filter_map(|i| i.group_id.as_deref())
        .filter(|g| {
            items
                .iter()
                .filter(|i| i.group_id.as_deref() == Some(*g))
                .all(|i| scope.contains(&i.id))
        })
        .collect();
    let mut unit_of_key: Vec<String> = vec![];
    let mut units: Vec<Vec<usize>> = vec![];
    for (b, block) in blocks.iter().enumerate() {
        let key = match nodes[block.host].item.group_id.as_deref() {
            Some(g) if whole_groups.contains(g) => format!("g:{g}"),
            _ => format!("b:{b}"),
        };
        match unit_of_key.iter().position(|k| *k == key) {
            Some(u) => units[u].push(b),
            None => {
                unit_of_key.push(key);
                units.push(vec![b]);
            }
        }
    }
    // Unit → (size, block → offset within the unit, centre now).
    struct Unit {
        w: f64,
        h: f64,
        offsets: Vec<(usize, f64, f64)>,
        home: (f64, f64),
        at: (f64, f64),
    }
    let mut packed: Vec<Unit> = units
        .iter()
        .map(|bs| {
            let area: f64 = bs
                .iter()
                .map(|b| (blocks[*b].w + GAP) * (blocks[*b].h + GAP))
                .sum();
            let widest = bs.iter().map(|b| blocks[*b].w).fold(0.0, f64::max);
            let cols = ((area * 1.6).sqrt() / (widest + GAP))
                .round()
                .clamp(1.0, bs.len() as f64) as usize;
            let mut heights = vec![0.0_f64; cols];
            let mut offsets = vec![];
            for &b in bs {
                let c = (0..cols)
                    .min_by(|x, y| heights[*x].total_cmp(&heights[*y]))
                    .unwrap_or(0);
                offsets.push((b, c as f64 * (widest + GAP), heights[c]));
                heights[c] += blocks[b].h + GAP;
            }
            let members: Vec<Rect> = bs
                .iter()
                .flat_map(|b| blocks[*b].local.iter().map(|l| nodes[l.0].rect))
                .collect();
            let now = Rect::around(&members).unwrap();
            Unit {
                w: cols as f64 * (widest + GAP) - GAP,
                h: heights.iter().fold(0.0_f64, |a, b| a.max(*b)) - GAP,
                offsets,
                home: (now.x, now.y),
                at: (now.x, now.y),
            }
        })
        .collect();

    // 3. Place: links pull units together, home holds them, overlaps push apart.
    let mut unit_of_node = vec![0; nodes.len()];
    for (u, bs) in units.iter().enumerate() {
        for b in bs {
            for l in &blocks[*b].local {
                unit_of_node[l.0] = u;
            }
        }
    }
    let mut pulls: HashMap<(usize, usize), f64> = HashMap::new();
    for l in links {
        let (Some(&f), Some(&t)) = (at.get(l.from_item.as_str()), at.get(l.to_item.as_str()))
        else {
            continue;
        };
        let (a, b) = (unit_of_node[f], unit_of_node[t]);
        if a != b {
            *pulls.entry((a.min(b), a.max(b))).or_default() += 1.0;
        }
    }
    let mut pulls: Vec<((usize, usize), f64)> = pulls.into_iter().collect();
    pulls.sort_by_key(|p| p.0);
    let rect = |u: &Unit| Rect {
        x: u.at.0,
        y: u.at.1,
        w: u.w,
        h: u.h,
    };
    let separate = |packed: &mut Vec<Unit>| -> bool {
        let mut moved = false;
        for a in 0..packed.len() {
            for b in a + 1..packed.len() {
                let (ra, rb) = (rect(&packed[a]), rect(&packed[b]));
                if !ra.overlaps(&rb, GAP) {
                    continue;
                }
                moved = true;
                let dx = (ra.w + rb.w) / 2.0 + GAP - (rb.x - ra.x).abs();
                let dy = (ra.h + rb.h) / 2.0 + GAP - (rb.y - ra.y).abs();
                // Out along the shallower overlap, half each; a tie goes down.
                let (sx, sy) = if dx < dy {
                    (if rb.x >= ra.x { 1.0 } else { -1.0 } * dx / 2.0, 0.0)
                } else {
                    (0.0, if rb.y >= ra.y { 1.0 } else { -1.0 } * dy / 2.0)
                };
                packed[a].at = (packed[a].at.0 - sx, packed[a].at.1 - sy);
                packed[b].at = (packed[b].at.0 + sx, packed[b].at.1 + sy);
            }
        }
        moved
    };
    for _ in 0..ROUNDS {
        for &((a, b), weight) in &pulls {
            let (pa, pb) = (packed[a].at, packed[b].at);
            let (dx, dy) = (pb.0 - pa.0, pb.1 - pa.1);
            let d = dx.hypot(dy).max(1.0);
            let rest =
                (packed[a].w.max(packed[a].h) + packed[b].w.max(packed[b].h)) / 2.0 + 3.0 * GAP;
            if d > rest {
                let k = (d - rest) / d * 0.08 * weight.min(4.0) / 2.0;
                packed[a].at = (pa.0 + dx * k, pa.1 + dy * k);
                packed[b].at = (pb.0 - dx * k, pb.1 - dy * k);
            }
        }
        for u in &mut packed {
            u.at = (
                u.at.0 + (u.home.0 - u.at.0) * 0.05,
                u.at.1 + (u.home.1 - u.at.1) * 0.05,
            );
        }
        separate(&mut packed);
    }
    for _ in 0..SEPARATE_PASSES {
        if !separate(&mut packed) {
            break;
        }
    }

    // 4. Settle: keep the set's top left, then clear what does not move.
    let was = Rect::around(&nodes.iter().map(|n| n.rect).collect::<Vec<_>>()).unwrap();
    let now = Rect::around(&packed.iter().map(rect).collect::<Vec<_>>()).unwrap();
    let (sx, sy) = (
        place::snap(was.left() - now.left()),
        place::snap(was.top() - now.top()),
    );
    let mut taken: Vec<Rect> = items
        .iter()
        .filter(|i| !scope.contains(&i.id))
        .map(Rect::of)
        .collect();
    let placed: Vec<Rect> = packed
        .iter()
        .map(|u| Rect {
            x: u.at.0 + sx,
            y: u.at.1 + sy,
            ..rect(u)
        })
        .collect();
    let mut moves = vec![];
    let mut to: HashMap<String, (f64, f64)> = HashMap::new();
    for (u, unit) in packed.iter().enumerate() {
        let mut r = placed[u];
        let others: Vec<Rect> = taken
            .iter()
            .copied()
            .chain(
                placed
                    .iter()
                    .enumerate()
                    .filter(|(v, _)| *v != u)
                    .map(|(_, p)| *p),
            )
            .collect();
        if others.iter().any(|o| r.overlaps(o, GAP / 2.0)) {
            r = place::place(r, Side::Near, (r.w, r.h), &others);
        }
        taken.push(r);
        let (left, top) = (place::snap(r.left()), place::snap(r.top()));
        for &(b, ox, oy) in &unit.offsets {
            for &(n, lx, ly) in &blocks[b].local {
                let i = nodes[n].item;
                let c = (
                    place::snap(left + ox + lx) + i.width / 2.0,
                    place::snap(top + oy + ly) + i.height / 2.0,
                );
                if (c.0 - i.x).abs() > 0.5 || (c.1 - i.y).abs() > 0.5 {
                    moves.push((
                        i.id.clone(),
                        Rect {
                            x: c.0,
                            y: c.1,
                            w: i.width,
                            h: i.height,
                        },
                    ));
                    to.insert(i.id.clone(), c);
                }
            }
        }
    }
    moves.sort_by(|a, b| a.0.cmp(&b.0));
    let mut docked: Vec<(String, String)> = sat
        .iter()
        .map(|(n, (h, _, _))| (nodes[*n].item.id.clone(), nodes[*h].item.id.clone()))
        .collect();
    docked.sort();
    Plan {
        after: score(items, links, &to),
        moves,
        docked,
        before,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(id: &str, kind: &str, x: f64, y: f64, w: f64, h: f64) -> ItemRow {
        ItemRow {
            id: id.into(),
            kind: kind.into(),
            lang: None,
            body: Some(String::new()),
            revision: 1,
            group_id: None,
            x,
            y,
            width: w,
            height: h,
            rotation: 0.0,
            z: 0.0,
            opacity: 1.0,
            flip_x: false,
            flip_y: false,
            crop_x: None,
            crop_y: None,
            crop_w: None,
            crop_h: None,
            asset_id: None,
            intrinsic_width: None,
            intrinsic_height: None,
            mime_type: None,
            ref_no: 1,
            collides: true,
            text_scale: None,
            home_x: None,
            home_y: None,
            element_boxes: None,
            element_rev: None,
            content_rev: 0,
        }
    }

    fn link(from: &str, to: &str, t: &str) -> LinkRow {
        LinkRow {
            id: format!("{from}>{to}"),
            from_item: from.into(),
            from_element: None,
            to_item: to.into(),
            to_element: None,
            link_type: t.into(),
            created_by: None,
            created_by_agent: None,
            created_at: String::new(),
            view: None,
            path: None,
            name: None,
        }
    }

    fn all(items: &[ItemRow]) -> HashSet<String> {
        items.iter().map(|i| i.id.clone()).collect()
    }

    /// A pile: a diagram, three notes about it scattered far away, one on top of another.
    fn pile() -> (Vec<ItemRow>, Vec<LinkRow>) {
        let items = vec![
            item("d", "diagram", 0.0, 0.0, 480.0, 360.0),
            item("a", "note", 3000.0, -2000.0, 320.0, 200.0),
            item("b", "note", -2500.0, 1800.0, 320.0, 160.0),
            item("c", "note", -2500.0, 1850.0, 320.0, 160.0),
            item("x", "note", 1200.0, 1200.0, 320.0, 120.0),
        ];
        let links = vec![
            link("a", "d", "describes"),
            link("b", "d", "comments"),
            link("c", "d", "describes"),
        ];
        (items, links)
    }

    #[test]
    fn notes_about_a_diagram_dock_beside_it_and_nothing_overlaps() {
        let (items, links) = pile();
        let plan = tidy(&items, &links, &all(&items));
        assert_eq!(plan.before.overlaps, 1);
        assert_eq!(plan.after.overlaps, 0, "{:?}", plan.after);
        assert_eq!(plan.docked.len(), 3);
        assert!(
            plan.after.median_link < 100.0,
            "docked notes sit beside: {:?}",
            plan.after
        );
    }

    #[test]
    fn the_same_board_tidies_the_same_way() {
        let (items, links) = pile();
        let a = tidy(&items, &links, &all(&items));
        let b = tidy(&items, &links, &all(&items));
        assert_eq!(a.moves, b.moves);
    }

    #[test]
    fn what_is_outside_the_set_never_moves_and_is_kept_clear_of() {
        let (items, links) = pile();
        let scope: HashSet<String> = ["d", "a", "b", "c"].map(String::from).into();
        let plan = tidy(&items, &links, &scope);
        assert!(plan.moves.iter().all(|(id, _)| id != "x"));
        let x = Rect::of(&items[4]);
        assert!(plan.moves.iter().all(|(_, r)| !r.overlaps(&x, 0.0)));
    }

    #[test]
    fn a_hub_keeps_at_most_four_margin_notes() {
        let mut items = vec![item("d", "diagram", 0.0, 0.0, 480.0, 360.0)];
        let mut links = vec![];
        for n in 0..7 {
            let id = format!("n{n}");
            items.push(item(
                &id,
                "note",
                2000.0 + 400.0 * n as f64,
                0.0,
                320.0,
                160.0,
            ));
            links.push(link(&id, "d", "describes"));
        }
        let plan = tidy(&items, &links, &all(&items));
        assert_eq!(plan.docked.len(), MAX_DOCKED);
        assert_eq!(plan.after.overlaps, 0);
    }

    /// The whole of a real board, exported as `items.json` and `links.json`
    /// (the probe's format) in `$TIDY_BOARD`: prints the score and writes
    /// `tidied.json`, id → centre. `cargo test --lib tidy::tests::real_board -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn real_board() {
        let dir = std::env::var("TIDY_BOARD").expect("TIDY_BOARD");
        let read = |f: &str| -> Vec<serde_json::Value> {
            serde_json::from_str(&std::fs::read_to_string(format!("{dir}/{f}")).unwrap()).unwrap()
        };
        let items: Vec<ItemRow> = read("items.json")
            .iter()
            .map(|v| {
                let mut i = item(
                    v["id"].as_str().unwrap(),
                    v["kind"].as_str().unwrap(),
                    v["x"].as_f64().unwrap(),
                    v["y"].as_f64().unwrap(),
                    v["w"].as_f64().unwrap(),
                    v["h"].as_f64().unwrap(),
                );
                i.group_id = v["g"].as_str().map(String::from);
                i.element_boxes = v["eb"].as_str().map(String::from);
                i.element_rev = Some(1);
                i
            })
            .collect();
        let links: Vec<LinkRow> = read("links.json")
            .iter()
            .map(|v| LinkRow {
                from_element: v["fe"].as_str().map(String::from),
                to_element: v["te"].as_str().map(String::from),
                ..link(
                    v["f"].as_str().unwrap(),
                    v["t"].as_str().unwrap(),
                    v["ty"].as_str().unwrap(),
                )
            })
            .collect();
        let t = std::time::Instant::now();
        let plan = tidy(&items, &links, &all(&items));
        println!("{:?} ms", t.elapsed().as_millis());
        println!(
            "before {:?}\nafter  {:?}\ndocked {}, moved {}",
            plan.before,
            plan.after,
            plan.docked.len(),
            plan.moves.len()
        );
        let out: HashMap<&str, (f64, f64)> = plan
            .moves
            .iter()
            .map(|(id, r)| (id.as_str(), (r.x, r.y)))
            .collect();
        std::fs::write(
            format!("{dir}/tidied.json"),
            serde_json::to_string(&out).unwrap(),
        )
        .unwrap();
    }

    #[test]
    fn a_note_in_another_frame_stays_in_its_frame() {
        let (mut items, links) = pile();
        items[1].group_id = Some("g".into());
        let plan = tidy(&items, &links, &all(&items));
        assert!(plan.docked.iter().all(|(s, _)| s != "a"));
    }
}
