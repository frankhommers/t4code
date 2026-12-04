package expo.modules.t3composereditor

import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.PorterDuff
import android.graphics.PorterDuffColorFilter
import android.graphics.RectF
import android.graphics.Typeface
import android.text.TextPaint
import android.text.TextUtils
import com.facebook.react.common.assets.ReactFontManager
import kotlin.math.ceil
import kotlin.math.min

class T3ContextChip(
  content: Content,
  fontSize: Float,
  private val color: Int,
  private val textColor: Int = color,
  maximumWidth: Float,
  density: Float
) {
  /** What the chip says: its name, the size beside it, and the glyph that leads it. */
  data class Content(
    val label: String,
    val detail: String = "",
    val badge: String = "",
    val comment: String = "",
    val iconUri: String = "",
    val tintsIcon: Boolean = false
  )

  private val paint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
    textSize = fontSize
    typeface = chipTypeface()
    color = this@T3ContextChip.color
  }
  private val em = fontSize

  private val detailPaint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
    textSize = fontSize * 0.84f
    typeface = chipTypeface()
    color = this@T3ContextChip.color
  }
  private val commentPaint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
    textSize = fontSize
    typeface = Typeface.create("sans-serif", Typeface.NORMAL)
    color = this@T3ContextChip.textColor
  }
  private val badgePaint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
    textSize = (fontSize * 0.68f).coerceAtLeast(density * 10f)
    typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
    color = badgeForegroundColor(this@T3ContextChip.color)
  }
  private val badgeBgPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = this@T3ContextChip.color
  }
  private val badgeText = content.badge
  private val hasBadge = badgeText.isNotEmpty()
  private val commentText = content.comment
  private val hasComment = commentText.isNotEmpty()
  private val isCitationStyle = hasBadge || hasComment
  private val detailText = if (content.detail.isEmpty()) "" else " ${content.detail}"
  private val detailWidth = if (detailText.isEmpty()) 0f else detailPaint.measureText(detailText)

  val iconUri = content.iconUri
  private val iconPaint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG).apply {
    if (content.tintsIcon) {
      colorFilter =
        PorterDuffColorFilter(this@T3ContextChip.color, PorterDuff.Mode.SRC_IN)
    }
  }
  private val padding = density * 5
  private val badgeHeight = em * 0.96f
  private val badgeWidth = if (hasBadge) {
    maxOf(badgeHeight, ceil(badgePaint.measureText(badgeText) + density * 7f))
  } else {
    0f
  }
  private val iconSlot = when {
    hasBadge -> badgeWidth + density * 5f
    iconUri.isEmpty() -> 0f
    else -> em * 1.25f
  }
  private val commentGap = density * 6f
  private val availableContentWidth = (maximumWidth.coerceAtLeast(em * 3) - iconSlot - padding * 2).coerceAtLeast(em * 3)
  private val quoteNaturalWidth = paint.measureText(content.label)
  private val commentNaturalWidth = if (hasComment) commentPaint.measureText(commentText) else 0f
  private val quoteBudgetWidth = if (isCitationStyle && hasComment) {
    if (quoteNaturalWidth + commentGap + commentNaturalWidth <= availableContentWidth) {
      quoteNaturalWidth
    } else {
      min(quoteNaturalWidth, availableContentWidth * 0.44f)
    }
  } else {
    min(quoteNaturalWidth, (availableContentWidth - detailWidth).coerceAtLeast(0f))
  }
  private val text = TextUtils.ellipsize(
    content.label,
    paint,
    quoteBudgetWidth,
    if (isCitationStyle) TextUtils.TruncateAt.END else TextUtils.TruncateAt.MIDDLE
  ).toString()
  private val drawnQuoteWidth = paint.measureText(text)
  private val drawnComment = if (isCitationStyle && hasComment) {
    val budget = (availableContentWidth - drawnQuoteWidth - commentGap).coerceAtLeast(0f)
    if (budget > 0f) {
      TextUtils.ellipsize(commentText, commentPaint, budget, TextUtils.TruncateAt.END).toString()
    } else {
      ""
    }
  } else {
    ""
  }
  private val drawnCommentWidth = if (drawnComment.isEmpty()) 0f else commentPaint.measureText(drawnComment)
  val width = ceil(
    min(
      maximumWidth.coerceAtLeast(em * 3),
      drawnQuoteWidth +
        (if (drawnComment.isNotEmpty()) commentGap + drawnCommentWidth else detailWidth) +
        iconSlot +
        padding * 2
    )
  )
  val height = ceil(paint.fontMetrics.descent - paint.fontMetrics.ascent)

  fun draw(canvas: Canvas, x: Float, y: Float) {
    canvas.save()
    canvas.translate(x, y)
    if (hasBadge) {
      val top = (height - badgeHeight) / 2f
      val rect = RectF(padding, top, padding + badgeWidth, top + badgeHeight)
      canvas.drawRoundRect(rect, badgeHeight / 2f, badgeHeight / 2f, badgeBgPaint)
      val fm = badgePaint.fontMetrics
      val textWidth = badgePaint.measureText(badgeText)
      canvas.drawText(
        badgeText,
        rect.left + (rect.width() - textWidth) / 2f,
        rect.centerY() - (fm.ascent + fm.descent) / 2f,
        badgePaint
      )
    } else {
      T3ChipIcons.cached(iconUri)?.let {
        val top = (height - em) / 2
        canvas.drawBitmap(it, null, RectF(padding, top, padding + em, top + em), iconPaint)
      }
    }
    val baseline = -paint.fontMetrics.ascent
    canvas.drawText(text, padding + iconSlot, baseline, paint)
    if (drawnComment.isNotEmpty()) {
      canvas.drawText(
        drawnComment,
        padding + iconSlot + drawnQuoteWidth + commentGap,
        baseline,
        commentPaint
      )
    } else if (detailText.isNotEmpty()) {
      canvas.drawText(
        detailText,
        padding + iconSlot + drawnQuoteWidth,
        baseline,
        detailPaint
      )
    }
    canvas.restore()
  }

  companion object {
    private const val CHIP_FONT_FAMILY = "DMSans-Medium"

    private fun badgeForegroundColor(background: Int): Int {
      val luminance =
        (0.299 * Color.red(background) + 0.587 * Color.green(background) + 0.114 * Color.blue(background)) / 255.0
      return if (luminance < 0.62) Color.WHITE else Color.BLACK
    }

    // Matches the iOS chips; builds without the bundled font keep the platform medium.
    private fun chipTypeface(): Typeface {
      val fonts = ReactFontManager.getInstance()
      return if (CHIP_FONT_FAMILY in fonts.customFontFamilies) {
        fonts.getTypeface(CHIP_FONT_FAMILY, Typeface.NORMAL, null)
      } else {
        Typeface.create("sans-serif-medium", Typeface.NORMAL)
      }
    }

    fun color(
      value: String,
      fallback: Int
    ): Int = runCatching {
      // React Native hex colors put alpha last; Android's parser puts it first.
      val androidColor = if (value.length == 9 && value.startsWith("#")) {
        "#${value.takeLast(2)}${value.substring(1, 7)}"
      } else {
        value
      }
      Color.parseColor(androidColor)
    }.getOrDefault(fallback)
  }
}
