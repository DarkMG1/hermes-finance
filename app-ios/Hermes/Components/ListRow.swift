import SwiftUI

struct ListRow<Trailing: View>: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let title: String
    var subtitle: String?
    var wraps = false
    @ViewBuilder var trailing: Trailing

    var body: some View {
        let stacked = wraps && typeSize.isAccessibilitySize
        let layout = stacked
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: Space.xs))
            : AnyLayout(HStackLayout(spacing: Space.m))
        layout {
            VStack(alignment: .leading, spacing: Space.xs) {
                Text(title).textStyle(.body)
                if let subtitle { Text(subtitle).textStyle(.caption, color: Palette.secondaryText) }
            }
            .lineLimit(wraps ? nil : 1)
            .multilineTextAlignment(.leading)
            .fixedSize(horizontal: false, vertical: wraps)
            if stacked {
                trailing.lineLimit(1).minimumScaleFactor(0.5)
            } else {
                Spacer(minLength: Space.s)
                trailing.layoutPriority(wraps ? 1 : 0)
            }
        }
        .frame(maxWidth: stacked ? .infinity : nil, alignment: .leading)
        .padding(.vertical, Space.xs)
        .contentShape(Rectangle())
    }
}

extension ListRow where Trailing == EmptyView {
    init(title: String, subtitle: String? = nil, wraps: Bool = false) {
        self.init(title: title, subtitle: subtitle, wraps: wraps) { EmptyView() }
    }
}

struct SelectionRow: View {
    let title: String
    let selected: Bool

    var body: some View {
        HStack {
            Text(title).textStyle(.body)
            Spacer()
            if selected { Image(systemName: "checkmark").foregroundStyle(Palette.accent) }
        }
        .contentShape(Rectangle())
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}
