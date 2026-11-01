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

    func testSingleSearchResultLinks() {
        let l = linker([product(3, "Scotch bonnet pepper")])
        XCTAssertEqual(l.link(DraftItem(text: "Scotch bonnet")).productId, 3)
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
