# Product Identity and Matching

## Purpose and Scope

This module owns HomeHub's one notion of "the same product" (SH3-4): a deterministic, pure service that compares what a member is adding (a typed name, optionally a scanned barcode or a package size) with the household's products (shopping-list items, pantry batches, Barcode Library products) and returns ranked candidates, each with how it matched. It suggests; it never merges similar products on its own: whole, skim, chocolate, almond and lactose-free milk are different products, and a bare "milk" next to "Whole milk" is only offered for confirmation.

It does not own any write. Merging quantities stays with [Shopping Lists](../shopping/README.md) (`addItemsToList`, the merge transaction, the server's item operations); the add flows that call the service decide what to show and what to save. Household aliases are an input only: storing them is a later step (see **Data Model and Persistence**).

## User-Facing Capabilities

- While typing in the shopping quick-add field (an open list and the overview's Grocery list), a name that matches a still-needed item on that list shows one line under the field: "Whole milk is already on the list · +1" (the first entry that matches, deterministic, no AI request).
- On submit, an entry that only resembles a needed item ("milk" for "Whole milk", "eggs" for "Large eggs (dozen)"), an alias match, or the same name with a different package size is asked about once, before anything is saved or the field is cleared. One panel holds every such entry of the submission; each shows the existing item ("Whole milk, 1 gallon requested"), what the pantry holds of the same product ("In the pantry: Whole milk (2 items of 1 gallon)"), the result of raising it ("Increase quantity: Whole milk: 1 → 2"), **Increase quantity** and **Add as a new item**. Once every entry is answered the submission is saved with those answers; any change to the field (typing, or an earlier submission's late failures put back) drops the question. Names that are the same beyond doubt (only case, accents, punctuation and plurals differ: "Eggs." and "egg") merge on their own, as same-name merges always did; names equal only once a size, a multipack count or a packaging word is set aside ("Bag of rice" and "Rice", "Whole milk 128 fl oz" and "Whole milk, 1 gallon") are asked about. Focus stays in the field, so a second Enter answers nothing.
- The Add Item dialog shows the same line under Item Name and asks the same question before saving a typed name (not a scan).
- The command palette (desktop and the phone quick-add sheet) offers a matching needed item ("Whole milk is already on the list · +1", with "Whole milk, 1 requested" under it) without moving the add: an explicit add ("Can you add milk to groceries?") stays first with the match right after it; for a bare guess ("milk") the record results lead, the match comes after them and the add stays last (QA3-2); choosing it opens the preview, with **Increase quantity** chosen only for a match that merges on its own, else asking. The plain add and a voice preview open the preview, which asks for each similar entry and keeps Confirm disabled until it is answered (Item mode's Enter, which normally saves at once, opens that preview instead when an entry needs an answer); an answered entry reads "Increase quantity: Whole milk: 1 → 2" or "Milk is added as a new item."
- The kitchen scan station's scan card (SH3-22, see [Barcode Library](../barcode-library/README.md), "The scan card") runs the matcher over its destination list's items for **Add to list** (`listMatch` in `src/lib/barcode/scan-card.ts`, barcode first, then the name and package size): a sure match shows "Cola is already on the list · +1" and the add raises that item (`mergeInto`); any other match shows the same line with "+1 to Milk" and **Add as a new item** (`forceNew`) instead of Add to list, and nothing merges without that tap.
- Offline nothing merges (transactions cannot run), so nothing is asked.

## Entry Points

- `src/lib/products/normalise.ts`: `itemNameKey` (the stored `nameKey`, re-exported from `src/lib/shopping/items.ts`), `productName` (the matching key, its words and a size read from the name), `readSize`, `sizesCompatible`, `singularWord`.
- `src/lib/products/matching.ts`: `matchProducts` (ranked `ProductMatch` list), `autoMergeTarget` (behind `findMergeTarget`), `shoppingCandidates`, `pantryCandidates`, `libraryCandidates`, types `ProductCandidate`, `ProductQuery`, `HouseholdAlias`, `MatchKind`.
- `src/lib/products/suggestion.ts`: `neededSuggestion`, `firstSuggestion`, `forList`, `choicesToAsk`, and the copy (`typingLine`, `requestedLine`, `mergePreview`, `pantryLine`, `choiceQuestion`).
- `src/components/shopping/product-choice.tsx`: the shared question (`ProductChoice`).
- Callers: `src/lib/shopping/items.ts` (`findMergeTarget`, `mergeTargetFor`), `src/lib/shopping/add-items.ts`, `src/components/shopping/quick-add-bar.tsx`, `src/components/shopping-list-client.tsx` (quick add, overview, Add Item), `src/components/command/command-palette.tsx` and `src/components/command/use-command-index.ts` (palette), and, through `findMergeTarget`, `src/lib/server/shopping-item-operations.ts`.

## Architecture and Data Flow

Two keys are computed from a name, both after the same clean-up (trademark signs removed, accents folded with NFKD, lower case, "&" read as "and", punctuation and brackets become spaces while a decimal point and "2%" stay, letter-hyphen-letter split), with two-word qualifiers joined so they stay one variant ("lactose-free", "low-fat", "semi-skimmed", "half-and-half") and every word made singular ("eggs" → "egg", "berries" → "berry", "tomatoes" → "tomato"; "hummus" and "swiss" keep their s):

- `strictKey` folds nothing else: every number, size and packaging word stays. Only this key (or the stored `itemNameKey`) can make a match automatic.
- `productName(...).key` also takes sizes out into `size` (an amount with a unit, "1 gallon", "1.5L", "450 g", "12-ct", "64 fl oz", with a multipack count, "6 x 330 ml"; or a unit that is a size on its own, "dozen", "half gallon", "gallon"), drops filler words (`a`, `an`, `the`, `of`, `some`, `for`) and drops a packaging word (`pack`, `bag`, `box`, `bottle`, `carton`, `jar`, `tin`, `can`, `container`, `tub`, ...) only where a product word follows it ("bag of rice" → "rice"; "Trash can" and "Bread box" keep theirs). Other numbers stay ("SPF 30 sunscreen", "Size 4 diapers").

Brand names are not recognised: they stay qualifiers.

`matchProducts(query, candidates, { aliases })` gives each candidate at most one kind, strongest first:

1. `barcode`: both have a barcode and `sameBarcode` (Barcode Library's `normalizeGtin`: UPC-A, EAN-13, UPC-E, EAN-8 and GTIN-14 forms of one code are one product). `auto` when the sizes agree.
2. `exact`: the same stored key (`itemNameKey`), the same `strictKey` or the same `productName` key. `auto` only for the stored or strict key, with agreeing sizes and no barcode conflict (two different barcodes are two products that share a name).
3. `alias`: the typed key is a household alias whose product key is the candidate's. Never `auto`.
4. `similar`: one name is the end of the other with only variant qualifiers in front ("milk" / "Whole milk", "peanut butter" / "Crunchy peanut butter", "tomatoes" / "Cherry tomatoes"). Never `auto`. Two names that each carry their own qualifiers ("whole milk" / "almond milk") do not match, and a qualifier that makes a different product (`DIFFERENT_PRODUCT`: peanut, almond, coconut, oat, soy, chocolate, ice, sour, cream, ...) is never offered ("butter" / "Peanut butter", "milk" / "Coconut milk", "cream" / "Ice cream"). Words are compared whole, so "egg" never matches "Eggplant".

Sizes agree when either is unknown, or both are the same dimension (weight, volume, count), the same package kind for counted packages (cans are not bottles) and the same amount within 1% after conversion ("1 gallon" = "128 fl oz", "1 kg" = "1000 g", "1 dozen" = "12 items"). Results are ranked by kind, then still-needed shopping items, bought ones, pantry batches and library products, then input order.

`autoMergeTarget` (and so `findMergeTarget`) first returns the first needed item with the same stored key, exactly as before SH3-4, then the first needed item that is an `auto` exact match (same `strictKey`); similar names, and names that differ in a number, a size or a packaging word ("Size 4 diapers" / "Size 5 diapers", "Trash can" / "Trash bags", "Bread box" / "Bread", "Milk" / "Milk 1 gallon"), never merge there. Its callers pass names only, so a stored size never blocks it. `mergeTargetFor(items, entry)` applies the member's answer: `mergeTargetId` names a needed item to raise, `null` never merges, absent lets `findMergeTarget` decide; a chosen item that is gone or no longer needed gets a new item.

The add flows use `choicesToAsk` (entries without an answer whose best needed match is not `auto`) and `neededSuggestion` / `firstSuggestion` (the best still-needed shopping match plus the pantry batches that match by barcode, exact name or alias). The shopping page builds candidates from the shown list's live items and the page's pantry listener; the palette builds them from its index (needed items of every list, each with its `listId`, and the pantry) and narrows them to the intent's list with `forList`. No extra Firestore read is made for matching.

## Data Model and Persistence

The service reads only what callers pass: shopping items (`id`, `name`, `status`, `quantity`, `barcode`, `size`, `sizeUnit`), pantry batches (`id`, `name`, `packages` or legacy `quantity`, `packageSize`, `unit`, `barcode`) and library products (document ID = barcode, `name`). It writes nothing and adds no Firestore path. The member's answer travels on the entry as `mergeTargetId` (`AddEntry` in `src/lib/shopping/add-items.ts`, the palette's shopping intent items) and is never stored.

`itemNameKey` is unchanged and still the stored `nameKey`; `productName` keys are computed on the fly and never persisted.

Household aliases (`HouseholdAlias`: `alias` → product `name`) are accepted as data but not yet stored or learned. Persisting confirmed aliases (for example after "Increase quantity" on a similar match) needs its own Firestore path, rules and tests and is a later step.

## Authentication, Roles, and Security

None of its own: the service is pure and runs wherever its callers run. Writes still go through Shopping's client save path (`addItemsToList`, `shopping.edit` in the rules) or its server item operations; an explicit `mergeTargetId` is only a merge target the merge transaction re-reads and accepts while the item is still needed, exactly like an automatic match.

## Integrations and Background Processing

None. No AI, no network, no Cloud Function, no environment variable: every match is computed in memory on each keystroke.

## Cross-Module Dependencies

- [Shopping Lists](../shopping/README.md) calls it for the automatic merge (`findMergeTarget`, also on the server), the answer-aware merge (`mergeTargetFor`), quick add and Add Item.
- [Application Shell and Dashboard](../application-shell/README.md) (command palette, quick-add sheet, voice, Item mode) calls it for the "already on the list" option and the preview's question.
- [Barcode Scanning and Household Library](../barcode-library/README.md) supplies `sameBarcode` (`src/lib/barcode/gtin.ts`) and library products as candidates.
- [Pantry Inventory and Recipes](../pantry-recipes/README.md) supplies pantry batches as candidates (stock shown in the question).
- Uses `formatQuantity` from `src/lib/quantity.ts`.

## Invariants and Failure Behavior

- Pure and deterministic: no Firebase, AI or Shopping-module imports (checked in `tests/unit/product-matching.test.ts`), so the same input always gives the same ranked answer.
- Only `barcode` and `exact` matches can be `auto`, an exact one only on the stored or strict key, and only with agreeing sizes and no barcode conflict; `alias` and `similar` always need the member's answer.
- A question belongs to the draft it was asked about: in the quick-add field it is shown and answered only while the field still holds the text it asked about, so new text, and failed entries of an earlier submission put back in the field, drop it (the quantity is part of the text); in Add Item an edited name, quantity or category hides it, and an answer checks the draft again (`sameDraft`) and never submits values captured when it was asked; in the palette the answer is applied to the preview's current items.
- One suggestion per entry: with "Whole milk" and "Skim milk" both needed, "milk" is offered the first in list order (the other is still there to tick or raise from the list).
- The question never takes focus on a button: the quick-add field keeps focus, Add Item and the palette preview focus the question text, so pressing Enter twice never answers it.
- Pantry stock is read as Pantry v2 batches (`readPantryBatch`), so a legacy measured amount ("Jasmine rice, 4 lbs") is one package of that size, never four.
- Different variants and different products are never offered; the service errs towards "no match", which falls back to adding a new item (the behaviour before SH3-4).
- `findMergeTarget` still merges everything it merged before (same stored key, first needed item in list order) and never a purchased item.
- An empty or size-only name matches nothing.
- Offline the add flows ask nothing, because nothing merges offline.
- The wall tablet's kitchen quick add, Scan to tick and the stacked palette preview do not ask yet: the tablet and the stacked preview save through `findMergeTarget` (only automatic matches merge; similar names and names differing in a size or packaging word are added as new items), and Scan to tick keeps its own same-name check.

## Validation

- `npm run test:unit` runs `tests/unit/product-matching.test.ts`: names (stored key unchanged, strict key, case, accents, punctuation, plurals, qualifiers, joined qualifiers, trademark signs, packaging words kept where they are the product, other numbers kept), names differing in a number, size or packaging word never merged on their own (diapers, trash can / bags, bread box, SPF, bag of rice), two needed variants of one generic name, legacy pantry amounts, sizes from names and units (gallon / fl oz, kg / g, oz / lb, dozen / items, weight vs volume, cans vs bottles, unknown never conflicts), the original finding ("milk" and "eggs" only similar to "Whole milk" and "Large eggs (dozen)", never merged), milk variants (each matches only itself), token traps (egg / eggplant, butter / peanut butter, milk / coconut milk, milk / milk chocolate, cream / ice cream), exact plurals, sizes keeping an exact name apart, barcode equivalence (UPC-A / EAN-13, UPC-E / UPC-A, a size mismatch), two barcodes, aliases, ranking, `findMergeTarget` equivalence and widening, `mergeTargetFor`, the copy, `forList` / `firstSuggestion`, `choicesToAsk` and `sameDraft` (with a source check that Add Item answers only the current draft). `tests/unit/shopping-logic.test.ts` keeps its `findMergeTarget` cases and checks the save path reads `mergeTargetFor(knownItems, entry)`.
- `tests/e2e/product-matching.spec.ts` (emulators): quick add's typing line, the question with the existing item and the preview, Increase quantity raising Whole milk and leaving Almond milk alone, two questions in one panel answered with Add as a new item, an exact plural merging on its own and new text dropping a question, Add Item's line and question, a quantity edited while Add Item asks dropping the question and the re-asked answer saving the new quantity, and the palette's match right after an explicit add and the preview's question gating Confirm. `tests/e2e/quickadd-shell.spec.ts` keeps the explicit add first and, for a bare "yogurt", the records first and the add last, with the match (from items other specs leave) allowed between them.
- Manually: on a list with "Whole milk", type "milk" in the quick-add field, the overview's field, Add Item and the palette; check the line, the question, both answers, and that offline (DevTools) nothing is asked.

## When This Document Must Be Updated

Update this README when the matching rules (normalisation, units, the different-product list, the kinds or `auto`), the ranking, `findMergeTarget` / `mergeTargetFor`, the copy, the add flows that call the service, alias handling (including when aliases start being stored), or the surfaces that ask change.
