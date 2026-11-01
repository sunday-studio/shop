# Voice lists

Say a list in the List tab and review it before it is added. Works offline once the English speech model is on the phone. Source: `ios/Shop/Shop/Features/Voice/`.

## What you can say

- Plain items: "milk, eggs and bread".
- Quantities and units: "two kilos of chicken", "500 g rice", "a bottle of olive oil", "half a dozen eggs".
- Notes: "bananas, but make sure they're ripe", "tomatoes (the vine ones)".
- Groupings (checklists): "Jerk chicken list: chicken, thyme", "for the BBQ, buns and burgers", "make a list called weekend with pancake mix and maple syrup", "add buns to the BBQ list".
- Back to the main list: "for the main list: eggs", "everything else: milk".

After a grouping is named, everything said belongs to it until another is named or you say "main list" / "everything else". Started from a group's "..." menu → "Say items", everything goes into that group.

## How it works

1. **Capture** (`SpeechCapture.swift`): `SpeechAnalyzer` (iOS 26), English only, on device. Needs only the microphone permission.
2. **Parse** (`OnDeviceListParser.swift`, `RuleBasedListParser.swift`): Apple's on-device language model turns the transcript into groupings and items; the rule-based parser is the fallback when the model is missing, fails or finds nothing. Anything the model returns that was not said is dropped.
3. **Link** (`DraftLinker.swift`): an item is linked to a catalog product only on an exact name or English-name match, so it gets the cheapest-shop hint. A partial match (chicken vs chicken breast) is offered as a "Link product?" chip, never linked silently.
4. **Review** (`VoiceListTray.swift`): edit or remove items, rename or remove groupings, pick a product. Nothing is written to the list until "Add N items".
5. **Commit** (`VoiceListSession.commit`): groupings go through `ShoppingListStore.createGroup`, loose items through `add`; both queue offline like any other edit. The list has no unit field, so "2 kg" goes in the note; a bare count stays a quantity.

## Privacy

Audio and transcripts are processed on the iPhone by Apple's speech and language models. Nothing is sent to the Shop server or any third party; only the items you confirm are saved to your list, the same as items typed in. The microphone is used only while the tray is listening.

## Tests

- Unit: `ShopTests/VoiceListTests.swift` (parser, linker, session with a scripted microphone, model parser with a fake model).
- `-mock` launches use a scripted microphone that "hears" a fixed phrase, so the tray can be driven without speech.
- `testRealModelStructuresASpokenList` runs the real model and is skipped where it can't generate (simulator hosts without model assets).

## Real-device checklist

Run on an iPhone with Apple Intelligence on, first with the phone online, then in airplane mode:

- [ ] First tap on the mic asks for microphone access; denying shows "Open Settings".
- [ ] First use downloads the English speech model; after that it works in airplane mode.
- [ ] The live transcript follows your speech; Done opens the review.
- [ ] "Milk, two kilos of chicken, and for the BBQ: buns and burgers" gives Milk and Chicken (2 kg) on the main list and a BBQ group with two items.
- [ ] A product you already have ("eggs") is linked; "chicken" does not silently link to "chicken breast".
- [ ] Editing, removing, renaming a group and "Say again" in the review work; closing the tray writes nothing.
- [ ] Add N items: items appear at once, sync after reconnecting, no duplicates.
- [ ] "Say items" from a group's menu puts everything into that group.
- [ ] Noisy room, an accent, a 30-second dictation, silence ("I didn't catch anything").
- [ ] Turn Apple Intelligence off: the rule-based parser takes over with no error.
- [ ] VoiceOver reads the transcript, the review rows and "Remove ...".

## Not built yet

- Changing quantity or moving an item between groupings in the review (edit the text, or remove and say it again).
- Languages other than English.
- An automated UI test for the tray.
