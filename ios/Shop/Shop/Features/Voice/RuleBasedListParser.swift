import Foundation

/// Splits a transcript into items, quantities and spoken groupings with plain rules. Works on every
/// device, so it is both the first parser and the fallback when the on-device model is unavailable.
///
/// Groupings are recognised from phrases like "jerk chicken list: ...", "for the BBQ, ...",
/// "make a list called Weekend with ...", and "add buns to the BBQ list". Once a grouping is named,
/// later sentences belong to it until another grouping, or "for the main list" / "everything else".
nonisolated struct RuleBasedListParser: ListDraftParser {
    func parse(_ transcript: String) async throws -> VoiceListDraft { Self.parseSync(transcript) }

    static func parseSync(_ transcript: String) -> VoiceListDraft {
        var draft = VoiceListDraft()
        var current: Int?   // index into draft.groups; nil = main list

        func groupIndex(named name: String) -> Int {
            if let i = draft.groups.firstIndex(where: { $0.name.caseInsensitiveCompare(name) == .orderedSame }) { return i }
            draft.groups.append(DraftGroup(name: name))
            return draft.groups.count - 1
        }
        func append(_ items: [DraftItem], to target: Int?) {
            if let target { draft.groups[target].items += items } else { draft.looseItems += items }
        }

        for sentence in sentences(transcript) {
            if Rx.match(#"^(?:please )?(?:make|create|start)\b.*\blist$"#, sentence) != nil, Rx.match(#"\b(?:called|named|for)\b"#, sentence) == nil {
                continue   // "make a list" with no name carries nothing
            }

            // One-off: "add buns to the BBQ list" does not move the current grouping.
            if let m = Rx.match(#"^(?:please )?(?:add|put) (.+?) (?:to|on|onto|in) (?:the |my |our )?(.+?) list$"#, sentence) {
                let target = groupName(m[2]).map { groupIndex(named: $0) }
                append(items(m[1]), to: target)
                continue
            }

            // "everything else" / "the main list" returns to the main list.
            if let m = Rx.match(#"^(?:and )?(?:for )?(?:everything else|(?:the |my )?(?:main|shopping) list)\b[\s:,]*(.*)$"#, sentence) {
                current = nil
                append(items(m[1]), to: nil)
                continue
            }

            if let (name, rest) = header(sentence) {
                current = name.map { groupIndex(named: $0) }
                append(items(rest), to: current)
                continue
            }

            append(items(sentence), to: current)
        }

        return draft
    }

    // MARK: Sentences and headers

    private static func sentences(_ transcript: String) -> [String] {
        Rx.replace(#"(?<!\d)\.(?!\d)|[;!?\n]"#, in: transcript, with: "\n")
            .split(separator: "\n")
            .map { String($0).trimmedSpeech }
            .filter { !$0.isEmpty }
    }

    /// (grouping name or nil for the main list, remaining words). nil when the sentence is not a header.
    private static func header(_ s: String) -> (String?, String)? {
        let patterns = [
            #"^(?:please )?(?:make|create|start|begin)(?: me)?(?: a| an)?(?: new)?(?: shopping)? list(?: called| named| for)? (.+?)(?:\s*[:,]\s*|\s+(?:with|including|containing|and add|add|and put|to include)\s+|$)(.*)$"#,
            #"^(?:for|in|under)(?: the| my)? (.+?)(?:\s*[:,]\s*|\s+(?:add|get|buy|i need|we need|need|put)\s+)(.+)$"#,
            #"^(.+?) list\s*(?:[:,]\s*|\s+(?:with|add|including)\s+)(.+)$"#,
        ]
        for (n, pattern) in patterns.enumerated() {
            guard let m = Rx.match(pattern, s) else { continue }
            // Pattern 3 is greedy about sentences like "put milk on the list, and eggs".
            if n == 2, Rx.match(#"^(?:add|put|get|buy|grab|pick|i|we|please|also|and)\b|\b(?:on|to|in|onto)\s+(?:the|my|our)$"#, m[1]) != nil { continue }
            return (groupName(m[1]), m[2])
        }
        return nil
    }

    /// Cleans a spoken grouping name; nil means "the main list".
    private static func groupName(_ spoken: String) -> String? {
        var name = Rx.replace(#"^(?:(?:my|the|a|an|new|our|shopping|grocery)\s+)+"#, in: spoken.trimmedSpeech, with: "")
        name = Rx.replace(#"\s+list$"#, in: name, with: "").trimmedSpeech
        if ["", "main", "shopping", "grocery", "groceries", "usual", "everything else"].contains(name.lowercased()) { return nil }
        return name == name.lowercased() ? name.capitalized : name
    }

    // MARK: Items

    private static let protectedPhrases = ["salt and pepper", "mac and cheese", "fish and chips", "bread and butter", "pen and paper"]

    private static func items(_ body: String) -> [DraftItem] {
        var s = body
        for phrase in protectedPhrases {
            s = s.replacingOccurrences(of: phrase, with: phrase.replacingOccurrences(of: " and ", with: "\u{1}"), options: .caseInsensitive)
        }
        s = Rx.replace(#"\s*(?:,|;|\band then\b|\bthen\b|\band also\b|\balso\b|\bplus\b|\band\b)\s*"#, in: s, with: "\n")
        return s.split(separator: "\n").compactMap { makeItem(String($0).replacingOccurrences(of: "\u{1}", with: " and ")) }
    }

    private static func makeItem(_ raw: String) -> DraftItem? {
        var s = raw.trimmedSpeech
        var previous = ""
        while previous != s {
            previous = s
            s = Rx.replace(#"^(?:please|um+|uh+|okay|ok|so|and|also|then|add|get|buy|grab|pick up|i need|i want|we need|we want|need|put|some|my)\b[\s,]*"#, in: s, with: "").trimmedSpeech
        }

        var note: String?
        if let m = Rx.match(#"\(([^)]*)\)"#, s) {
            note = m[1].trimmedSpeech
            s = Rx.replace(#"\s*\([^)]*\)"#, in: s, with: "").trimmedSpeech
        }
        if let m = Rx.match(#"^(.+?)\s+(?:but|preferably|ideally|make sure|as long as)\s+(.+)$"#, s) {
            s = m[1].trimmedSpeech
            note = [note, Rx.replace(#"^make sure(?: that)?\s+"#, in: m[2], with: "").trimmedSpeech].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ", ")
        }

        var (qty, unit, rest) = splitQuantity(s)
        rest = Rx.replace(#"^(?:(?:of|the|some|a|an)\s+)+"#, in: rest, with: "").trimmedSpeech
        guard !rest.isEmpty else { return nil }
        if unit == "dozen" { qty = (qty ?? 1) * 12; unit = nil }

        let text = rest.prefix(1).uppercased() + rest.dropFirst()
        return DraftItem(text: text, qty: qty, unit: unit, note: (note?.isEmpty ?? true) ? nil : note)
    }

    // MARK: Quantity

    private static let units: [String: String] = {
        var map: [String: String] = [:]
        let table: [String: [String]] = [
            "kg": ["kg", "kgs", "kilo", "kilos", "kilogram", "kilograms"],
            "g": ["g", "gram", "grams"],
            "l": ["l", "litre", "litres", "liter", "liters"],
            "ml": ["ml", "millilitre", "millilitres", "milliliter", "milliliters"],
            "lb": ["lb", "lbs", "pound", "pounds"],
            "oz": ["oz", "ounce", "ounces"],
            "pack": ["pack", "packs", "packet", "packets", "package", "packages"],
            "bottle": ["bottle", "bottles"],
            "can": ["can", "cans"],
            "tin": ["tin", "tins"],
            "bag": ["bag", "bags"],
            "box": ["box", "boxes"],
            "bunch": ["bunch", "bunches"],
            "loaf": ["loaf", "loaves"],
            "jar": ["jar", "jars"],
            "carton": ["carton", "cartons"],
            "dozen": ["dozen", "dozens"],
        ]
        for (canonical, aliases) in table { for a in aliases { map[a] = canonical } }
        return map
    }()

    private static let numberWords: [String: Double] = [
        "zero": 0, "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8,
        "nine": 9, "ten": 10, "eleven": 11, "twelve": 12, "thirteen": 13, "fourteen": 14, "fifteen": 15,
        "sixteen": 16, "seventeen": 17, "eighteen": 18, "nineteen": 19, "twenty": 20, "thirty": 30,
        "forty": 40, "fifty": 50, "sixty": 60, "seventy": 70, "eighty": 80, "ninety": 90, "hundred": 100,
        "half": 0.5, "couple": 2,
    ]

    private static func parseNumber(_ tokens: [String], _ i: inout Int) -> Double? {
        guard i < tokens.count else { return nil }
        let t = tokens[i].lowercased()
        if Rx.match(#"^\d+(?:\.\d+)?$"#, t) != nil, let v = Double(t) { i += 1; return v }
        if let m = Rx.match(#"^(\d+)/(\d+)$"#, t), let a = Double(m[1]), let b = Double(m[2]), b != 0 { i += 1; return a / b }
        guard let v = numberWords[t] else { return nil }
        i += 1
        // "twenty one"
        if v >= 20, v < 100, i < tokens.count, let ones = numberWords[tokens[i].lowercased()], ones >= 1, ones <= 9 {
            i += 1
            return v + ones
        }
        return v
    }

    /// Leading quantity and unit: "two kilos of chicken", "500g rice", "a bottle of milk", "half a dozen eggs".
    private static func splitQuantity(_ s: String) -> (qty: Double?, unit: String?, rest: String) {
        let tokens = s.split(separator: " ").map(String.init)
        guard let first = tokens.first else { return (nil, nil, s) }

        if let m = Rx.match(#"^(\d+(?:\.\d+)?)(kg|g|ml|l|lbs|lb|oz)$"#, first), let q = Double(m[1]) {
            return (q, units[m[2].lowercased()], tokens.dropFirst().joined(separator: " "))
        }

        var j = 0
        let article = ["a", "an"].contains(first.lowercased())
        if article { j = 1 }
        var k = j
        if let q = parseNumber(tokens, &k) {
            if q == 0.5, k < tokens.count, ["a", "an"].contains(tokens[k].lowercased()) { k += 1 }
            if k < tokens.count, tokens[k].lowercased() == "of" { k += 1 }
            var unit: String?
            if k < tokens.count, let u = units[tokens[k].lowercased()] {
                unit = u
                k += 1
                if k < tokens.count, tokens[k].lowercased() == "of" { k += 1 }
            }
            return (q, unit, tokens[k...].joined(separator: " "))
        }
        if article, j < tokens.count, let u = units[tokens[j].lowercased()] {
            var k = j + 1
            if k < tokens.count, tokens[k].lowercased() == "of" { k += 1 }
            return (1, u, tokens[k...].joined(separator: " "))
        }
        return (nil, nil, tokens[j...].joined(separator: " "))
    }
}

// MARK: - Helpers

nonisolated private extension String {
    var trimmedSpeech: String {
        trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ",:;-")))
    }
}

/// Case-insensitive regex helpers; transcripts are small, so patterns are compiled per call.
nonisolated enum Rx {
    /// Capture groups (index 0 is the whole match; unmatched groups are ""), or nil when there is no match.
    static func match(_ pattern: String, _ s: String) -> [String]? {
        guard let re = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) else { return nil }
        let ns = s as NSString
        guard let m = re.firstMatch(in: s, range: NSRange(location: 0, length: ns.length)) else { return nil }
        return (0..<m.numberOfRanges).map { i in
            let r = m.range(at: i)
            return r.location == NSNotFound ? "" : ns.substring(with: r)
        }
    }

    static func replace(_ pattern: String, in s: String, with template: String) -> String {
        guard let re = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) else { return s }
        return re.stringByReplacingMatches(in: s, range: NSRange(location: 0, length: (s as NSString).length), withTemplate: template)
    }
}
