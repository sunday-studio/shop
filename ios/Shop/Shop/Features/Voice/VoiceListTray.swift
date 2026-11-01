import SwiftUI

/// "Say your list": listens, shows the words as they come, then a review where each item can be fixed
/// or removed before anything is added.
struct VoiceListTray: View {
    /// Say it into this checklist instead of the main list.
    var groupId: Int64? = nil
    var groupName: String? = nil

    @Environment(AppModel.self) private var app
    @Environment(TrayCoordinator.self) private var trays
    @State private var session: VoiceListSession?

    var body: some View {
        VStack(alignment: .leading, spacing: Space.lx) {
            TrayHeader(title: groupName.map { "Say items for \($0)" } ?? "Say your list")
            if let session {
                content(session)
            } else {
                ProgressView().frame(maxWidth: .infinity, minHeight: 120)
            }
        }
        .task {
            let made = VoiceListSession(capture: Self.makeCapture(), linker: .catalog(app.catalog), targetGroupId: groupId)
            session = made
            await made.start()
        }
        .onDisappear { session?.cancel() }
    }

    /// `-mock` launches (UI tests, previews) "hear" a fixed phrase so the flow runs without a microphone.
    private static func makeCapture() -> SpeechCapturing {
        if ProcessInfo.processInfo.arguments.contains("-mock") {
            return FakeSpeechCapture(phrases: ["Milk, two kilos of chicken.", "For the BBQ: buns and burgers."])
        }
        return AppleSpeechCapture()
    }

    @ViewBuilder
    private func content(_ session: VoiceListSession) -> some View {
        switch session.phase {
        case .idle, .preparing:
            ProgressView("Getting ready…").frame(maxWidth: .infinity, minHeight: 120)
        case .listening:
            listening(session)
        case .parsing:
            ProgressView("Sorting it out…").frame(maxWidth: .infinity, minHeight: 120)
        case .review:
            VoiceReview(session: session) { added in
                trays.dismiss()
                Task { @MainActor in
                    try? await Task.sleep(for: .milliseconds(350))
                    Haptics.play(.success)
                    _ = added
                    await app.list.sync()
                }
            }
        case .failed(let message, let canOpenSettings):
            failed(session, message: message, canOpenSettings: canOpenSettings)
        }
    }

    private func listening(_ session: VoiceListSession) -> some View {
        VStack(alignment: .leading, spacing: Space.lx) {
            Group {
                if session.transcript.isEmpty {
                    TypeStyle.input.sized(16).text("Listening… say what you need, e.g. “milk, two kilos of chicken, and for the BBQ: buns and burgers.”")
                        .foregroundStyle(Palette.ink3)
                } else {
                    TypeStyle.input.sized(16).text(session.transcript).foregroundStyle(Palette.ink)
                }
            }
            .frame(maxWidth: .infinity, minHeight: 90, alignment: .topLeading)
            .padding(Space.lx)
            .background(Palette.trayField, in: RoundedRectangle.continuous(Radius.input))
            .accessibilityLabel(session.transcript.isEmpty ? "Listening" : session.transcript)

            Button {
                Task { await session.finish() }
            } label: {
                HStack(spacing: Space.m) {
                    IconView(.micFill, size: 16, weight: .semibold)
                    TypeStyle.label.sized(16).text("Done")
                }
            }
            .buttonStyle(.shop(haptic: .success))
        }
    }

    private func failed(_ session: VoiceListSession, message: String, canOpenSettings: Bool) -> some View {
        VStack(alignment: .leading, spacing: Space.lx) {
            TypeStyle.rowSub.text(message).foregroundStyle(Palette.ink2)
            if canOpenSettings {
                Button {
                    if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                } label: { TypeStyle.label.sized(16).text("Open Settings") }
                .buttonStyle(.shop(haptic: .light))
            } else {
                Button { Task { await session.retry() } } label: { TypeStyle.label.sized(16).text("Try again") }
                    .buttonStyle(.shop(haptic: .light))
            }
        }
    }
}

// MARK: - Review

private struct VoiceReview: View {
    @Bindable var session: VoiceListSession
    let onAdded: (Int) -> Void
    @Environment(AppModel.self) private var app

    var body: some View {
        VStack(alignment: .leading, spacing: Space.lx) {
            ScrollView {
                VStack(alignment: .leading, spacing: Space.xl) {
                    if !session.draft.looseItems.isEmpty {
                        section(title: session.targetGroupId == nil ? "Main list" : nil) {
                            ForEach($session.draft.looseItems) { $item in row($item) }
                        }
                    }
                    ForEach($session.draft.groups) { $group in
                        section(title: nil, groupName: $group.name, groupId: group.id) {
                            ForEach($group.items) { $item in row($item) }
                            if group.items.isEmpty {
                                TypeStyle.rowSub.text("No items yet").foregroundStyle(Palette.ink3)
                            }
                        }
                    }
                }
            }
            .frame(maxHeight: 340)

            HStack(spacing: Space.m) {
                Button { Task { await session.retry() } } label: { TypeStyle.label.sized(16).text("Say again") }
                    .buttonStyle(.shop(.secondary))
                Button {
                    onAdded(session.commit(to: app.list))
                } label: {
                    TypeStyle.label.sized(16).text(addTitle)
                }
                .buttonStyle(.shop(haptic: .success))
                .disabled(session.draft.itemCount == 0 && session.draft.groups.isEmpty)
            }
        }
    }

    private var addTitle: String {
        let n = session.draft.itemCount
        return n == 1 ? "Add 1 item" : "Add \(n) items"
    }

    private func section<Content: View>(title: String?, groupName: Binding<String>? = nil, groupId: UUID? = nil, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: Space.m) {
            if let groupName, let groupId {
                HStack(spacing: Space.m) {
                    IconView(.list, size: 14, weight: .semibold).foregroundStyle(Palette.ink2)
                    TextField("Group name", text: groupName)
                        .font(TypeStyle.label.sized(15).font)
                        .foregroundStyle(Palette.ink)
                    Button { withAnimation(Motion.collapse) { session.removeGroup(groupId) } } label: {
                        IconView(.close, size: 12, weight: .bold).foregroundStyle(Palette.ink2)
                            .frame(width: Size.iconButtonSmall, height: Size.iconButtonSmall)
                    }
                    .accessibilityLabel("Remove group")
                }
            } else if let title {
                TypeStyle.label.text(title).foregroundStyle(Palette.ink2)
            }
            content()
        }
    }

    private func row(_ item: Binding<DraftItem>) -> some View {
        let value = item.wrappedValue
        return VStack(alignment: .leading, spacing: Space.s) {
            HStack(spacing: Space.m) {
                TextField("Item", text: item.text)
                    .font(TypeStyle.rowTitle.font)
                    .foregroundStyle(Palette.ink)
                if let detail = detail(value) {
                    TypeStyle.rowSub.text(detail).foregroundStyle(Palette.ink2)
                }
                if value.productId != nil {
                    IconView(.link, size: 13, weight: .semibold).foregroundStyle(Palette.blueText)
                        .accessibilityLabel("Linked to a product")
                }
                Button { withAnimation(Motion.collapse) { session.removeItem(value.id) } } label: {
                    IconView(.close, size: 12, weight: .bold).foregroundStyle(Palette.ink2)
                        .frame(width: Size.iconButtonSmall, height: Size.iconButtonSmall)
                        .background(Palette.trayField, in: Circle())
                }
                .accessibilityLabel("Remove \(value.text)")
            }
            if !value.candidates.isEmpty {
                FlowLayout(spacing: 6, lineSpacing: 6) {
                    ForEach(value.candidates) { c in
                        SuggestionChip(title: c.name, icon: .link) { session.link(value.id, to: c) }
                    }
                }
            }
        }
        .padding(.vertical, Space.xs)
    }

    /// "× 2", "2 kg", "ripe" — what was said besides the name.
    private func detail(_ item: DraftItem) -> String? {
        var parts: [String] = []
        if let q = item.qty {
            parts.append(item.unit.map { "\(Quantity.decimal(q)) \($0)" } ?? "× \(Quantity.decimal(q))")
        }
        if let note = item.note, !note.isEmpty { parts.append(note) }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}
