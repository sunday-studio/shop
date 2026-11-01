import XCTest
@testable import Shop

final class RuleBasedListParserTests: XCTestCase {
    private func parse(_ s: String) -> VoiceListDraft { RuleBasedListParser.parseSync(s) }

    private func summary(_ items: [DraftItem]) -> [String] {
        items.map { i in
            var parts = [i.text]
            if let q = i.qty { parts.append("q=\(q)") }
            if let u = i.unit { parts.append("u=\(u)") }
            if let n = i.note { parts.append("n=\(n)") }
            return parts.joined(separator: " ")
        }
    }

    func testPlainItemsSplitOnCommasAndAnd() {
        let d = parse("milk, eggs and bread")
        XCTAssertEqual(summary(d.looseItems), ["Milk", "Eggs", "Bread"])
        XCTAssertTrue(d.groups.isEmpty)
    }

    func testFillerAndPunctuationFromARealTranscript() {
        let d = parse("Okay, I need milk, and also some eggs, then bread.")
        XCTAssertEqual(summary(d.looseItems), ["Milk", "Eggs", "Bread"])
    }

    func testQuantitiesAndUnits() {
        let d = parse("two kilos of chicken, 500g rice, a bottle of olive oil, 3 apples, half a dozen eggs, a dozen buns")
        XCTAssertEqual(summary(d.looseItems), [
            "Chicken q=2.0 u=kg", "Rice q=500.0 u=g", "Olive oil q=1.0 u=bottle", "Apples q=3.0",
            "Eggs q=6.0", "Buns q=12.0",
        ])
    }

    func testNumberWordsAndCouple() {
        let d = parse("twenty one limes, a couple of onions, a banana")
        XCTAssertEqual(summary(d.looseItems), ["Limes q=21.0", "Onions q=2.0", "Banana"])
    }

    func testNotesFromParenthesesAndMarkers() {
        let d = parse("bananas but make sure they're ripe, tomatoes (the vine ones)")
        XCTAssertEqual(summary(d.looseItems), ["Bananas n=they're ripe", "Tomatoes n=the vine ones"])
    }

    func testProtectedPhrasesStayTogether() {
        let d = parse("salt and pepper, mac and cheese")
        XCTAssertEqual(summary(d.looseItems), ["Salt and pepper", "Mac and cheese"])
    }

    func testGroupingWithColon() {
        let d = parse("Jerk chicken list: two kilos of chicken, scotch bonnet, thyme")
        XCTAssertEqual(d.groups.map(\.name), ["Jerk chicken"])
        XCTAssertEqual(summary(d.groups[0].items), ["Chicken q=2.0 u=kg", "Scotch bonnet", "Thyme"])
        XCTAssertTrue(d.looseItems.isEmpty)
    }

    func testMakeAListCalled() {
        let d = parse("make a list called weekend with pancake mix and maple syrup")
        XCTAssertEqual(d.groups.map(\.name), ["Weekend"])
        XCTAssertEqual(summary(d.groups[0].items), ["Pancake mix", "Maple syrup"])
    }

    func testForTheGroupingKeepsLaterSentencesInIt() {
        let d = parse("For the BBQ, buns and burgers. Charcoal.")
        XCTAssertEqual(d.groups.map(\.name), ["BBQ"])
        XCTAssertEqual(summary(d.groups[0].items), ["Buns", "Burgers", "Charcoal"])
    }

    func testSeveralGroupingsAndLooseItems() {
        let d = parse("milk. For the BBQ: buns, burgers. Jerk chicken list: chicken, thyme. For the main list: eggs")
        XCTAssertEqual(summary(d.looseItems), ["Milk", "Eggs"])
        XCTAssertEqual(d.groups.map(\.name), ["BBQ", "Jerk chicken"])
        XCTAssertEqual(summary(d.groups[1].items), ["Chicken", "Thyme"])
    }

    func testAddToNamedListIsOneOff() {
        let d = parse("Add buns to the BBQ list. Milk")
        XCTAssertEqual(summary(d.groups[0].items), ["Buns"])
        XCTAssertEqual(summary(d.looseItems), ["Milk"])
    }

    func testAddToTheShoppingListIsMainList() {
        let d = parse("add milk to my shopping list")
        XCTAssertEqual(summary(d.looseItems), ["Milk"])
        XCTAssertTrue(d.groups.isEmpty)
    }

    func testRepeatedGroupingNameMerges() {
        let d = parse("For the BBQ: buns. Jerk chicken list: thyme. For the BBQ: charcoal")
        XCTAssertEqual(d.groups.map(\.name), ["BBQ", "Jerk chicken"])
        XCTAssertEqual(summary(d.groups[0].items), ["Buns", "Charcoal"])
    }

    func testEmptyAndNoise() {
        XCTAssertTrue(parse("").isEmpty)
        XCTAssertTrue(parse("um, uh").isEmpty)
        XCTAssertTrue(parse("make a list").isEmpty)
    }

    func testDecimalQuantityIsNotASentenceBreak() {
        XCTAssertEqual(summary(parse("1.5 kg potatoes").looseItems), ["Potatoes q=1.5 u=kg"])
    }
}

@MainActor
final class DraftLinkerTests: XCTestCase {
    private func product(_ id: Int, _ name: String, _ en: String? = nil) -> Product {
        let enJSON = en.map { ",\"name_en\":\"\($0)\"" } ?? ""
        let json = "{\"id\":\(id),\"name\":\"\(name)\",\"has_image\":false,\"created_at\":\"2026-10-01T10:00:00Z\",\"updated_at\":\"2026-10-02T10:00:00Z\"\(enJSON)}"
        return try! Coders.decoder().decode(Product.self, from: Data(json.utf8))
    }

    private func linker(_ products: [Product]) -> DraftLinker {
        DraftLinker { q in
            let f = ProductSearch.fold(q)
            return products.filter { p in ProductSearch.fold(p.name + " " + (p.nameEn ?? "")).contains(f) }
        }
    }

    func testExactNameLinks() {
        let l = linker([product(1, "Eggs"), product(2, "Egg noodles")])
        XCTAssertEqual(l.link(DraftItem(text: "Eggs")).productId, 1)
    }

    func testEnglishNameAndPluralVariantLink() {
        let l = linker([product(5, "Melk", "Milk")])
        XCTAssertEqual(l.link(DraftItem(text: "Milk")).productId, 5)
        let l2 = linker([product(6, "Banana")])
        XCTAssertEqual(l2.link(DraftItem(text: "Bananas")).productId, nil, "search for the plural finds nothing, so it stays free text")
    }

    func testASinglePartialMatchIsOfferedNotLinked() {
        let l = linker([product(3, "Chicken breast")])
        let item = l.link(DraftItem(text: "Chicken"))
        XCTAssertNil(item.productId, "chicken is not chicken breast")
        XCTAssertEqual(item.candidates.map(\.productId), [3])
    }

    func testAmbiguousStaysFreeTextWithCandidates() {
        let l = linker([product(1, "Milk whole"), product(2, "Milk semi"), product(3, "Milk oat"), product(4, "Milk skim")])
        let item = l.link(DraftItem(text: "Milk"))
        XCTAssertNil(item.productId)
        XCTAssertEqual(item.candidates.count, 3)
    }

    func testNoMatchStaysFreeText() {
        let item = linker([product(1, "Eggs")]).link(DraftItem(text: "Thyme"))
        XCTAssertNil(item.productId)
        XCTAssertTrue(item.candidates.isEmpty)
    }

    func testLinkWalksGroupsAndLooseItems() {
        let l = linker([product(1, "Eggs")])
        var d = VoiceListDraft()
        d.looseItems = [DraftItem(text: "Eggs")]
        d.groups = [DraftGroup(name: "BBQ", items: [DraftItem(text: "Eggs")])]
        let out = l.link(d)
        XCTAssertEqual(out.looseItems[0].productId, 1)
        XCTAssertEqual(out.groups[0].items[0].productId, 1)
    }
}

@MainActor
final class VoiceListSessionTests: XCTestCase {
    private func session(_ capture: FakeSpeechCapture, group: Int64? = nil) -> VoiceListSession {
        VoiceListSession(capture: capture, linker: DraftLinker { _ in [] }, targetGroupId: group)
    }

    /// Lets the listening task deliver the scripted phrases.
    private func settle() async { for _ in 0..<5 { await Task.yield() } }

    func testSpeakReviewAndCommitCreatesGroupsAndLooseItems() async {
        let s = session(FakeSpeechCapture(phrases: ["Milk, two kilos of chicken.", "For the BBQ: buns and burgers."]))
        await s.start()
        XCTAssertEqual(s.phase, .listening)
        await settle()
        await s.finish()
        XCTAssertEqual(s.phase, .review)
        XCTAssertEqual(s.draft.looseItems.map(\.text), ["Milk", "Chicken"])
        XCTAssertEqual(s.draft.groups.map(\.name), ["BBQ"])

        let (store, _) = makeListStore { _ in throw URLError(.notConnectedToInternet) }
        XCTAssertEqual(s.commit(to: store), 4)
        XCTAssertEqual(store.groups.map(\.name), ["BBQ"])
        XCTAssertEqual(store.items.count, 4)
        XCTAssertEqual(store.items.filter { $0.groupId == nil }.map(\.text).sorted(), ["Chicken", "Milk"])
        XCTAssertEqual(store.items.first { $0.text == "Chicken" }?.note, "2 kg")
        XCTAssertEqual(store.items.filter { $0.groupId != nil }.count, 2)
        XCTAssertEqual(s.phase, .idle)
    }

    func testNothingIsWrittenBeforeCommit() async {
        let s = session(FakeSpeechCapture(phrases: ["milk and eggs"]))
        await s.start(); await settle(); await s.finish()
        let (store, _) = makeListStore { _ in throw URLError(.notConnectedToInternet) }
        XCTAssertTrue(store.items.isEmpty)
        s.removeItem(s.draft.looseItems[0].id)
        s.cancel()
        XCTAssertTrue(store.items.isEmpty)
    }

    func testRemovingAnItemBeforeCommitLeavesItOut() async {
        let s = session(FakeSpeechCapture(phrases: ["milk, eggs and bread"]))
        await s.start(); await settle(); await s.finish()
        s.removeItem(s.draft.looseItems[1].id)
        let (store, _) = makeListStore { _ in throw URLError(.notConnectedToInternet) }
        XCTAssertEqual(s.commit(to: store), 2)
        XCTAssertEqual(store.items.map(\.text).sorted(), ["Bread", "Milk"])
    }

    func testInsideAGroupEverythingGoesToThatGroup() async {
        let s = session(FakeSpeechCapture(phrases: ["buns. For the party: cups"]), group: 42)
        await s.start(); await settle(); await s.finish()
        let (store, _) = makeListStore { _ in throw URLError(.notConnectedToInternet) }
        s.commit(to: store)
        XCTAssertTrue(store.groups.isEmpty)
        XCTAssertEqual(Set(store.items.map(\.text)), ["Buns", "Cups"])
        XCTAssertTrue(store.items.allSatisfy { $0.groupId == 42 })
    }

    func testMicrophoneDeniedOffersSettings() async {
        let s = session(FakeSpeechCapture(phrases: [], failure: .microphoneDenied))
        await s.start()
        guard case .failed(_, let canOpenSettings) = s.phase else { return XCTFail("expected failed, got \(s.phase)") }
        XCTAssertTrue(canOpenSettings)
    }

    func testSilenceFailsWithoutOpeningTheReview() async {
        let s = session(FakeSpeechCapture(phrases: []))
        await s.start()
        await s.finish()
        guard case .failed(_, let canOpenSettings) = s.phase else { return XCTFail("expected failed, got \(s.phase)") }
        XCTAssertFalse(canOpenSettings)
    }

    func testCancelStopsTheMicrophone() async {
        let capture = FakeSpeechCapture(phrases: ["milk"])
        let s = session(capture)
        await s.start()
        s.cancel()
        await settle()
        XCTAssertTrue(capture.stopped)
        XCTAssertEqual(s.phase, .idle)
    }

    func testUnitGoesInTheNoteAndBareCountStaysAQuantity() {
        XCTAssertEqual(VoiceListSession.line(DraftItem(text: "Rice", qty: 500, unit: "g")).note, "500 g")
        XCTAssertNil(VoiceListSession.line(DraftItem(text: "Rice", qty: 500, unit: "g")).qty)
        let apples = VoiceListSession.line(DraftItem(text: "Apples", qty: 3, note: "green"))
        XCTAssertEqual(apples.qty, 3)
        XCTAssertEqual(apples.note, "green")
    }
}

private func item(_ name: String, _ qty: Double? = nil, _ unit: String? = nil, _ note: String? = nil) -> GeneratedItem {
    GeneratedItem(name: name, quantity: qty, unit: unit, note: note)
}

final class OnDeviceListParserTests: XCTestCase {
    private func parser(_ result: @escaping @Sendable (String, String?) throws -> GeneratedDraft) -> OnDeviceListParser {
        OnDeviceListParser(generate: { try result($0, $1) })
    }

    func testMapsGroupsLooseItemsAndQuantities() async throws {
        let p = parser { _, _ in
            GeneratedDraft(
                groups: [GeneratedGroup(name: "bbq", items: [item("buns"), item("burgers", 8)])],
                looseItems: [item("chicken", 2, "kg", "free range")])
        }
        let d = try await p.parse("two kilos of chicken free range for the bbq buns and 8 burgers")
        XCTAssertEqual(d.groups.map(\.name), ["Bbq"])
        XCTAssertEqual(d.groups[0].items.map(\.text), ["Buns", "Burgers"])
        XCTAssertEqual(d.groups[0].items[1].qty, 8)
        XCTAssertEqual(d.looseItems[0].text, "Chicken")
        XCTAssertEqual(d.looseItems[0].unit, "kg")
        XCTAssertEqual(d.looseItems[0].note, "free range")
    }

    func testItemsTheSpeakerDidNotSayAreDropped() async throws {
        let p = parser { _, _ in GeneratedDraft(groups: [], looseItems: [item("milk"), item("butter"), item("bananas")]) }
        let d = try await p.parse("milk and banana")
        XCTAssertEqual(d.looseItems.map(\.text), ["Milk", "Bananas"], "butter was invented; banana/bananas is a plural variant")
    }

    func testDozenBecomesTwelveAndUnitWithoutQuantityIsDropped() async throws {
        let p = parser { _, _ in GeneratedDraft(groups: [], looseItems: [item("eggs", 2, "dozen"), item("rice", nil, "kg")]) }
        let d = try await p.parse("two dozen eggs and rice")
        XCTAssertEqual(d.looseItems[0].qty, 24)
        XCTAssertNil(d.looseItems[0].unit)
        XCTAssertNil(d.looseItems[1].unit)
    }

    func testLongDictationIsChunkedAndGroupsMerge() async throws {
        let calls = Calls()
        let p = OnDeviceListParser(generate: { text, continuing in
            await calls.record(continuing)
            return text.contains("buns")
                ? GeneratedDraft(groups: [GeneratedGroup(name: "BBQ", items: [GeneratedItem(name: "buns", quantity: nil, unit: nil, note: nil)])], looseItems: [])
                : GeneratedDraft(groups: [GeneratedGroup(name: "bbq", items: [GeneratedItem(name: "charcoal", quantity: nil, unit: nil, note: nil)])], looseItems: [])
        }, maxChunkCharacters: 40)
        let d = try await p.parse("For the BBQ we need buns and more. Then also some charcoal for the grill.")
        XCTAssertEqual(d.groups.count, 1)
        XCTAssertEqual(d.groups[0].items.map(\.text), ["Buns", "Charcoal"])
        let seen = await calls.values
        XCTAssertEqual(seen, [nil, "BBQ"], "the second chunk is told which grouping was in progress")
    }

    func testChunkingKeepsShortTranscriptsWhole() {
        XCTAssertEqual(OnDeviceListParser.chunks(of: "milk and eggs", maxCharacters: 700), ["milk and eggs"])
        XCTAssertTrue(OnDeviceListParser.chunks(of: "   ", maxCharacters: 700).isEmpty)
    }

    /// Runs the real model; skipped on machines without Apple Intelligence (simulator hosts, CI).
    func testRealModelStructuresASpokenList() async throws {
        try XCTSkipUnless(OnDeviceListParser.isAvailable, "the on-device model isn't available here")
        let d: VoiceListDraft
        do {
            d = try await OnDeviceListParser().parse("Milk, two kilos of chicken, and for the BBQ buns and burgers")
        } catch {
            // Reported "available" but generation fails: the model assets aren't installed (e.g. a simulator host).
            throw XCTSkip("the on-device model can't generate here: \(error.localizedDescription)")
        }
        XCTAssertEqual(d.groups.map { $0.name.lowercased() }, ["bbq"])
        XCTAssertEqual(d.groups.first?.items.map { $0.text.lowercased() }.sorted(), ["buns", "burgers"])
        XCTAssertTrue(d.looseItems.contains { $0.text.lowercased() == "milk" })
        XCTAssertEqual(d.looseItems.first { $0.text.lowercased() == "chicken" }?.qty, 2)
    }

    func testFallbackUsedWhenTheModelThrowsOrFindsNothing() async throws {
        struct Boom: Error {}
        let throwing = FallbackListParser(primary: parser { _, _ in throw Boom() }, fallback: RuleBasedListParser())
        let a = try await throwing.parse("milk and eggs")
        XCTAssertEqual(a.looseItems.map(\.text), ["Milk", "Eggs"])
        let empty = FallbackListParser(primary: parser { _, _ in GeneratedDraft(groups: [], looseItems: []) }, fallback: RuleBasedListParser())
        let b = try await empty.parse("bread")
        XCTAssertEqual(b.looseItems.map(\.text), ["Bread"])
    }
}

private actor Calls {
    private(set) var values: [String?] = []
    func record(_ v: String?) { values.append(v) }
}
