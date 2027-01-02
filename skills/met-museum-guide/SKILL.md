---
name: met-museum-guide
description: Gates for the met_* tools, the Metropolitan Museum of Art collection. Budgeting met_get_object fetches under the Met firewall, reading the attributions matchField artistOrCulture returns, padding date windows, splitting a search past its 10,000-match window, reading geoLocation matches, and reading and counting medium matches. Use before counting, comparing, or listing Met holdings, attributing works to an artist or culture, or filtering by date, place, or object type.
license: Apache-2.0
metadata:
  author: "cyanheads"
  version: "1.4"
---

## Scope

Object records and the CC0 images of public-domain works from The Metropolitan Museum of Art's keyless Collection API. It has no artist or constituent lookup (no tool takes a constituentID), no exhibition data, and no list of the values medium or geoLocation accept.

## Gates

### Fetch only the records the answer needs

- A search or list total, with its object IDs, answers how many and which. Fetch records only when the answer turns on a per-record field (CC0 status, attribution, exact dates), and say whether each figure counts every match or only the records you read.
- When `met_search_collections` or `met_list_objects` returns `rows` and `rowsAsOf` (a local Open Access CSV mirror is configured), read `title`, `objectName`, `artistPrefix`, `artistDisplayName`, `artistSuffix`, `artistRole`, `objectDate`, `accessionNumber`, `creditLine`, `GalleryNumber`, and `isPublicDomain` from `rows` without spending `met_get_object` calls. Blank titles (`title: null`, common on Asian Art works) usually mean the export omits a title the live API still carries rather than that the work is untitled, so fetch the record with `met_get_object` when you need the title. Because the export lists contributors in cross-reference order rather than the Met's display order, a mirror row carries the first non-excluded contributor and can name a different lead than `met_get_object` on works with several contributors (for example, `345205` leads with editor Lucy Audubon in `rows` and author Robert Williams Buchanan on `met_get_object`); call `met_get_object` when attribution is decisive or a non-maker role such as `Editor` appears. Any ID missing from the export (reported in `notice`) or needing images, measurements, constituents, or tags still comes from `met_get_object`.
- One met_get_object call fetches up to 20 records, so a full 500-ID page is 25 calls and 500 Met requests. Before starting one, narrow the search or fetch a sample, and tell the user which you did.
- The one-call-at-a-time rule in the server instructions covers searches too: a breakdown by department is 19 searches, sent one after another.

### Read the attribution before naming a maker

- A matchField artistOrCulture result is not a list of one person's own works. It includes qualified attributions (437403, "Style of" Rembrandt, for q "Rembrandt") and works matched through their culture alone (240180, with no artist and culture "Greek, Attic", for q "Attic"). Before counting a result as someone's work, read artistPrefix, artistRole, and artistSuffix on each record — or on mirror `rows` when returned — and report any prefix, suffix (such as "(?)"), or non-maker role (such as "Patron" or "Former Attribution") with the name. Mirror `rows` pick the first non-excluded contributor in CSV export order, which can differ from `met_get_object`'s lead on multi-contributor works (345205 leads with editor Lucy Audubon in `rows`, author Robert Williams Buchanan on `met_get_object`), so confirm contested or multi-contributor attributions with `met_get_object`.
- A multi-word artistOrCulture search can match another artist: 12544, by James M. Sommerville, comes back for q "James M. Hart". Read artistDisplayName on each record before naming its maker.
- It leaves out works where the person is only another constituent (742412, with Rembrandt as sitter; 770799, "After Rembrandt"). For works after, about, or depicting a person, search without matchField and read constituents on the records.

### Pad date windows, then select by overlap

- For works from a period, search a window padded at least ten years past each end, since the date filter drops any span that crosses a bound: 54305, "ca. 1832", is stored as 1822 to 1842. Then fetch the records and keep those whose objectBeginDate to objectEndDate overlaps the period. Give dates from objectDate, not from the stored bounds.
- A window that spans year 0 also brings in undated records. Drop them or say they are undated.

### Split a search past 10,000 matches

- To reach every match of a search over 10,000, split it into parts that each total under 10,000, by departmentId or by hasImages true and false, and check that the parts' totals add up to the whole before calling the walk complete.
- Departments 7 (The Cloisters) and 17 (Medieval Art) each report the combined total of both. Count that total once.
- Never split by adjacent date windows. An object whose span crosses the boundary lands in neither window, and undated records land only in a window that spans year 0.

### Take a geoLocation match from the filter

- Cite the filter as the evidence for a record's place, and never re-filter fetched records by country, region, or city to confirm a match: 240180 matches "Greece" with every place field empty.

### Take a medium match from the filter

- Cite the filter as the evidence for a record's type, and never re-check classification or objectName on the fetched record to confirm a match: 11069 matches "Watercolors" with classification "Drawings" and objectName "Drawing".
- Never add up totals split by medium. One object can match several values, so the sum double-counts: 11004 matches both "Paintings" and "Watercolors". Report each total on its own, or count distinct IDs across searches whose totals each fit the 10,000-match window.
