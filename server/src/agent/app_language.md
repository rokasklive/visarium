# App programs

Make an app with app_create(title, source), not item_create; connect its inputs
with link; run it with app_run, which says what is wrong. Change it with
item_edit.

A program is an app's source. Its first line is exactly `openui 1`. Then one
statement a line, `name = expression`, in any order; a list, object or call may
go over several lines inside its brackets. `#` starts a comment. `root` is
always `App(…)`:

```
openui 1
$appliances = null
$hours = 24
root = App([Figure("Energy a day", @Round(wh), "Wh"), Slider("Hours", $hours, 0, 24, 1)], {wh: wh}, @Fixed(wh) + " Wh a day")
wh = @Sum(@Each($appliances.rows, "r", r.Watts * $hours))
```

## Inputs

`$name` is an input. `$name = null` must be linked or set as a literal, or the
app waits for it; `$name = 24` has a default. Connect one with
link(type: "feeds", view, path, name: "name"). What each view gives:

- note `frontmatter`: an object; path "battery_kwh" gives one field.
- note `tables`: always with a path, "0" for the first table, which is
  `{headers, rows}`: read `$t.rows`, a list of objects by column header.
  link(from: "n1", to: "a1", type: "feeds", view: "tables", path: "0", name: "t")
- app `outputs`: its outputs object; path "loadWh" gives one.
- checklist `tasks`: `{title, tasks}`.

Cells are text; text that is a number (`"60"`, `"1,200"`) works as one in
arithmetic, comparisons, functions and charts.

## Outputs and tasks

App's second argument is what other apps read: publish exact numbers, and round
only what is shown (Figure, Text, the summary), unless asked otherwise; a list
is published as a list (`late.Customer`), not as @Join text. To set a
checklist's tasks, give App a fourth argument, a list of Task(id, done), and
link the app to that checklist with type "updates":
`App([…], {ok: ok}, "All good", [Task("t1", ok), Task("t2", n < 10)])`.
done false makes the task blocked.

## Values

Text in double quotes, numbers, `true`, `false`, `null`, lists `[a, b]`,
objects `{name: value}`. `a.b` reads a field; `r["Sun hours"]` one whose name
is not a plain word; `list[0]` an item. A field of a list is that field of each
item: `$t.rows.Watts` is a list, `list.length` its length. Operators:
`+ - * / %`, `== != < > <= >=`, `&& || !`, `condition ? a : b`. `+` adds two
numbers, or joins when either is text; two texts that are numbers are an error, as in `r.At + r.Units` of a table:
`@Sum([a, b])` adds them, `@Join([a, b], "")` joins. Operators work on one
value at a time: for a list, use @Each.

Nothing is read as 0 or left out: a field that is not there, text in
arithmetic, a division by zero, a list where a number goes or a wrong argument
ends the run in an error that names it, and nothing is published. There is no
HTML, style, colour, network, date, random number or state to keep; every
number shown should be worked out from inputs.

## Components

Arguments go by position, `?` may be left out (null skips one). `value` is text,
a number, true, false or null; `values` is a list of them. Lists of components
may be nested, so `[Col(…), @Each(…, Col(…))]` works.

- App(body: list, outputs: object, summary?: text, tasks?: list): The app: `body` is drawn top to bottom, `outputs` is an object other apps read, `summary` one line about the result, `tasks` the checklist tasks it sets.
- Row(items: list): Children side by side.
- Heading(text: any): A short heading.
- Text(text: any, muted?: true or false): A line of text; muted for side notes.
- Figure(label: text, value: any, unit?: text): A key number with its label and unit.
- Badge(text: text, status: "good" or "pending" or "bad"): A status word.
- Notice(text: text, bad?: true or false): A message the app owes the person.
- Table(cols: list): A table of Col columns.
- Col(label: text, values: list): One column of a Table.
- BarChart(labels: list, series: list, target?: number): Grouped bars, with an optional target line.
- LineChart(labels: list, series: list, target?: number): Lines over ordered labels, with an optional target line.
- Series(name: text, values: list): One named series of a chart: one value per label.
- Share(labels: list, values: list): Parts of a whole as one bar with a legend.
- Cells(cols: whole number, rows: whole number, filled: number): A grid of cols by rows equal spaces, the first `filled` of them taken: a capacity picture.
- Plan(width: number, height: number, boxes: list, rowLabel?: text): A plan drawn in your own units: Boxes inside an outline `width` by `height`, x from the left and y from the top. `rowLabel`, such as "U", numbers the rows from the bottom up, as a rack is.
- Box(label: any, x: number, y: number, w: number, h: number, group?: text): A labelled box of a Plan, in its units. Boxes of one `group` share a colour, named below the plan.
- Slider(label: text, value: $variable, min: number, max: number, step?: number): Sets a $variable by hand, declared on its own line with what it starts at ($discount = 10, then Slider("Discount", $discount, 0, 50, 5)); read it as $discount. The value is kept with the app and reruns it.
- Task(id: text, done: true or false): In App.tasks: sets task `id` of the checklist the app updates to done, or blocked.

## Functions

- @Each(list, "r", template) makes one template per item; "r" names the item inside it only: @Each($t.rows, "r", r.Watts * r.Hours).
- @Count(list).
- @First(list), null if it is empty.
- @Last(list), null if it is empty.
- @Sum(numbers), 0 if it is empty.
- @Avg(numbers), an error if it is empty.
- @Min(numbers), an error if it is empty.
- @Max(numbers), an error if it is empty.
- @Round(number or list, decimals?).
- @Abs(number or list).
- @Floor(number or list).
- @Ceil(number or list).
- @Sort(list, "field", "asc" or "desc"): numbers as numbers, anything else as text; "" sorts plain values.
- @Filter(list, "field", operator, value): == != > < >= <= or "contains", the operator in quotes; "" tests plain values.
- @GroupSum(rows: list, key: text, values: list): Sums `values` (one per row) by the rows' `key` field; [{key, value}], largest first.
- @Columns(rows: list, except?: text): The columns of any rows, less the one named `except`: [{name, values}], in table order. One Series for each charts a table without naming its columns.
- @Record(rows: list, key: text, value: text): An object from rows: each row's `key` field names its `value` field.
- @Join(items: list, separator?: text): Joins a list into text.
- @Fixed(number: any, decimals?: whole number): A number as text with that many decimals and thousands separators.

## Limits

The source is at most 16 KiB, an input at most 1,000 rows, and what it
draws at most 60 KiB. A run ends after a second, or 1,000,000 values worked out.
With every name written out in full, a program is at most 20,000 parts, 48
deep, with @Each at most 2 inside one another.

## Examples

Totals of a table, a share by category, and an object built from rows:

```
openui 1
$appliances = null
root = App([head, Share(cats.key, cats.value)], outputs, summary)
wh = @Each($appliances.rows, "r", r.Watts * r["Hours"])
total = @Sum(wh)
peak = @Sum($appliances.rows.Watts)
largest = @First(@Sort($appliances.rows, "Watts", "desc"))
cats = @GroupSum($appliances.rows, "Category", wh)
head = Row([Figure("Energy a day", @Round(total / 1000, 1), "kWh"), Figure("Peak draw", peak, "W")])
outputs = {loadWh: @Round(total), peakW: peak, largest: {name: largest.Appliance, watts: @Sum([largest.Watts])}, byCategory: @Record(cats, "key", "value")}
summary = @Fixed(total / 1000, 1) + " kWh a day; " + largest.Appliance + " draws most (" + @Fixed(@Sum([largest.Watts])) + " W)"
```

A chart of every column of a table, whatever they are:

```
openui 1
$sales = null
root = App([Heading("Sales by quarter"), BarChart(labels, bars), table], {totals: totals})
labels = $sales.rows.Quarter
cols = @Columns($sales.rows, "Quarter")
bars = @Each(cols, "c", Series(c.name, c.values))
table = Table([Col("Quarter", labels), @Each(cols, "c", Col(c.name, c.values))])
totals = @Record(@Each(cols, "c", {name: c.name, total: @Sum(c.values)}), "name", "total")
```

A slider:

```
openui 1
$battery_kwh = null
$load_wh = null
$reserve = 0.2
root = App([Figure("Autonomy", days, "days"), Figure("Usable", @Round(usable), "Wh"), Slider("Reserve", $reserve, 0, 0.5, 0.05)], {days: days, usableWh: @Round(usable)}, @Fixed(days, 1) + " days on a full battery, keeping " + @Round($reserve * 100) + "% in reserve")
usable = $battery_kwh * 1000 * (1 - $reserve)
days = @Round(usable / $load_wh, 1)
```

Checks over other apps, which set the tasks of a checklist:

```
openui 1
$solar = null
$battery = null
$load = null
$roof = null
$max_appliance_w = 2000
root = App([ready ? Badge("Ready to order", "good") : Badge("Not yet", "bad"), table], {ready: ready, failing: failing.name}, ready ? "Ready to order" : "Not yet: " + @Join(failing.name, "; "), @Each(checks, "c", Task(c.task, c.ok)))
checks = [c1, c2, c3, c4]
c1 = {task: "t1", name: "Darkest month covered", ok: $solar.worstRatio >= 1, now: $solar.worstMonth + ", " + @Round($solar.worstRatio * 100) + "%"}
c2 = {task: "t2", name: "Two days without sun", ok: $battery.days >= 2, now: @Fixed($battery.days, 1) + " days"}
c3 = {task: "t3", name: "Nothing over " + @Fixed($max_appliance_w / 1000, 1) + " kW", ok: $load.largest.watts <= $max_appliance_w, now: @Fixed($load.largest.watts / 1000, 1) + " kW"}
c4 = {task: "t4", name: "Panels fit the roof", ok: $roof.fits, now: $roof.wanted + " of " + $roof.max + " spaces"}
failing = @Filter(checks, "ok", "==", false)
ready = @Count(failing) == 0
table = Table([Col("Check", checks.name), Col("Now", checks.now), Col("Pass", @Each(checks, "c", c.ok ? "yes" : "no"))])
```

A rack:

```
openui 1
units = 12
devices = [
  {name: "Core switch", kind: "Network", at: 12, size: 1},
  {name: "Patch panel", kind: "Network", at: 11, size: 1},
  {name: "web-01", kind: "Compute", at: 9, size: 2},
  {name: "web-02", kind: "Compute", at: 7, size: 2},
  {name: "nas-01", kind: "Storage", at: 4, size: 3},
  {name: "UPS", kind: "Power", at: 1, size: 2}
]
root = App([Heading("Rack A1"), plan, Text(free, true)], {used: used, free: units - used}, free)
boxes = @Each(devices, "d", Box(d.name, 0, units - (d.at + d.size - 1), 1, d.size, d.kind))
plan = Plan(1, units, boxes, "U")
used = @Sum(devices.size)
free = used + " of " + units + " units used, " + (units - used) + " free"
```
