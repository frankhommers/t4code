import ExpoModulesCore
import UIKit

final class T3SegmentedControlView: ExpoView {
  let onSelectionChange = EventDispatcher()
  private let control = UISegmentedControl()
  private var appliedTrackColor: UIColor?
  private var appliedSelectedColor: UIColor?
  private var appliedTextColor: UIColor?
  private var appliedMutedColor: UIColor?
  private var appliedAppearance: String?

  var labels: [String] = [] {
    didSet {
      guard labels != oldValue else { return }
      UIView.performWithoutAnimation {
        control.removeAllSegments()
        for (index, label) in labels.enumerated() {
          control.insertSegment(withTitle: label, at: index, animated: false)
        }
        control.apportionsSegmentWidthsByContent = labels.count > 4
        updateColors()
        updateSelection()
        control.setNeedsLayout()
        control.layoutIfNeeded()
      }
    }
  }
  var selectedIndex = -1 { didSet { updateSelection() } }
  var trackColor: UIColor = .secondarySystemBackground {
    didSet {
      guard trackColor != appliedTrackColor else { return }
      appliedTrackColor = trackColor
      // iOS 26 draws its own Liquid Glass capsule track; a backing backgroundColor leaks past the
      // right cap when segment widths are apportioned by content.
      if #available(iOS 26.0, *) {
        control.backgroundColor = .clear
      } else {
        control.backgroundColor = trackColor
      }
    }
  }
  var selectedColor: UIColor = .secondarySystemFill {
    didSet {
      guard selectedColor != appliedSelectedColor else { return }
      appliedSelectedColor = selectedColor
      control.selectedSegmentTintColor = selectedColor
    }
  }
  var textColor: UIColor = .label {
    didSet {
      guard textColor != appliedTextColor else { return }
      appliedTextColor = textColor
      updateColors()
    }
  }
  var mutedColor: UIColor = .secondaryLabel {
    didSet {
      guard mutedColor != appliedMutedColor else { return }
      appliedMutedColor = mutedColor
      updateColors()
    }
  }
  var appearance = "light" {
    didSet {
      guard appearance != appliedAppearance else { return }
      appliedAppearance = appearance
      overrideUserInterfaceStyle = appearance == "dark" ? .dark : .light
    }
  }

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    if #available(iOS 26.0, *) {
      control.backgroundColor = .clear
    }
    addSubview(control)
    control.addTarget(self, action: #selector(selectionChanged), for: .valueChanged)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    guard control.frame != bounds else { return }
    UIView.performWithoutAnimation {
      control.frame = bounds
      control.layoutIfNeeded()
    }
  }

  private func updateSelection() {
    let index = labels.indices.contains(selectedIndex) ? selectedIndex : UISegmentedControl.noSegment
    // React echoes native selections while UIKit is still settling the glass lens.
    guard control.selectedSegmentIndex != index else { return }
    UIView.performWithoutAnimation {
      control.selectedSegmentIndex = index
      control.layoutIfNeeded()
    }
  }

  private func updateColors() {
    var normal: [NSAttributedString.Key: Any] = [.foregroundColor: mutedColor]
    var selected: [NSAttributedString.Key: Any] = [.foregroundColor: textColor]
    if labels.count > 5 {
      let font = UIFont.systemFont(ofSize: 12, weight: .medium)
      normal[.font] = font
      selected[.font] = font
    }
    control.setTitleTextAttributes(normal, for: .normal)
    control.setTitleTextAttributes(selected, for: .selected)
  }

  @objc private func selectionChanged() {
    onSelectionChange(["index": control.selectedSegmentIndex])
  }
}
