export const cardWidth = 1344
export const cardHeight = 768

export type BroadcastCardTemplateOptions = {
  kicker: string
  host: string
  day?: string
  headline: string
  metric?: string
  points?: readonly string[]
  quote?: string
  verifiedLabel: string
}

/** 严格转义所有动态文案，确保 HTML 模板只做纯数据渲染、不执行任何外部标记。 */
function escapeHtml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/** 根据字符长度动态选择醒目数字/关键词的字号，避免短词过小或长词换行溢出。 */
function metricFontSize(metric: string) {
  const count = [...metric].length
  if (count <= 5) return 64
  if (count <= 8) return 52
  if (count <= 13) return 40
  return 32
}

/** 生成与猫狗演播室配色呼应的广播级静态新闻图卡 HTML，底部留足 168px 字幕安全区。 */
export function buildBroadcastCardHtml(options: BroadcastCardTemplateOptions) {
  const headlineSize = [...options.headline].length > 20 ? 39 : 45
  const sourceBadge = options.day ? `${options.host}  ·  ${options.day}` : options.host
  const pointsMarkup = (options.points ?? []).map((item, idx) => `
    <div class="point-row">
      <div class="point-num">0${idx + 1}</div>
      <div class="point-text">${escapeHtml(item)}</div>
    </div>
  `).join('')

  let bodyMarkup: string
  if (options.metric && options.points?.length) {
    const size = metricFontSize(options.metric)
    bodyMarkup = `
      <div class="split-grid">
        <section class="metric-card">
          <div class="metric-accent"></div>
          <div class="metric-eyebrow">核心焦点</div>
          <div class="metric-value" style="font-size:${size}px">${escapeHtml(options.metric)}</div>
          <div class="metric-foot">
            <span class="dot-ok"></span>
            <span>${escapeHtml(options.verifiedLabel)}</span>
          </div>
        </section>
        <section class="points-card">
          <div class="panel-eyebrow">关键信息</div>
          <div class="points-list">${pointsMarkup}</div>
        </section>
      </div>`
  } else if (options.points?.length) {
    bodyMarkup = `
      <section class="points-card full-card">
        <div class="panel-eyebrow">新闻要点</div>
        <div class="points-list">${pointsMarkup}</div>
      </section>`
  } else {
    bodyMarkup = `
      <section class="quote-card">
        <div class="quote-mark">“</div>
        <div class="quote-body">${escapeHtml(options.quote ?? '')}</div>
        <div class="quote-foot">${escapeHtml(options.verifiedLabel)}</div>
      </section>`
  }

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${cardWidth}px;
    height: ${cardHeight}px;
    overflow: hidden;
    background: #071226;
    font-family: "Noto Sans CJK SC", "Source Han Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif;
    color: #f8fafc;
    -webkit-font-smoothing: antialiased;
  }
  .stage {
    position: relative;
    width: ${cardWidth}px;
    height: ${cardHeight}px;
    background:
      radial-gradient(640px 420px at 88% 12%, rgba(56, 189, 248, 0.22), transparent 72%),
      radial-gradient(520px 380px at 14% 84%, rgba(37, 99, 235, 0.18), transparent 70%),
      linear-gradient(135deg, #071226 0%, #0d2140 52%, #09172e 100%);
    display: flex;
    flex-direction: column;
    padding: 0 64px 168px;
  }
  .stage::before {
    content: "";
    position: absolute;
    inset: 0;
    background-image:
      linear-gradient(to right, rgba(148, 163, 184, 0.055) 1px, transparent 1px),
      linear-gradient(to bottom, rgba(148, 163, 184, 0.055) 1px, transparent 1px);
    background-size: 48px 48px;
    pointer-events: none;
  }
  .top-ribbon {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    height: 6px;
    background: linear-gradient(90deg, #38bdf8 0%, #2dd4bf 55%, #fbbf24 100%);
  }
  .header {
    position: relative;
    z-index: 2;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding-top: 36px;
    margin-bottom: 24px;
  }
  .kicker-pill {
    display: inline-flex;
    align-items: center;
    gap: 11px;
    padding: 8px 20px;
    border-radius: 999px;
    background: rgba(56, 189, 248, 0.14);
    border: 1px solid rgba(56, 189, 248, 0.38);
    color: #7dd3fc;
    font-size: 20px;
    font-weight: 700;
    letter-spacing: 0.05em;
  }
  .kicker-dot {
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: #2dd4bf;
    box-shadow: 0 0 12px rgba(45, 212, 191, 0.85);
  }
  .source-chip {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    padding: 8px 18px;
    border-radius: 10px;
    background: rgba(10, 23, 46, 0.72);
    border: 1px solid rgba(148, 163, 184, 0.24);
    color: #cbd5e1;
    font-size: 18px;
    font-weight: 500;
  }
  .source-tag {
    color: #5eead4;
    font-weight: 700;
  }
  .headline {
    position: relative;
    z-index: 2;
    font-size: ${headlineSize}px;
    font-weight: 800;
    line-height: 1.24;
    color: #f8fafc;
    letter-spacing: -0.01em;
    margin-bottom: 28px;
    text-shadow: 0 2px 18px rgba(2, 8, 23, 0.45);
  }
  .split-grid {
    position: relative;
    z-index: 2;
    display: flex;
    gap: 28px;
    flex: 1;
    min-height: 0;
  }
  .metric-card {
    position: relative;
    flex: 0 0 420px;
    border-radius: 22px;
    padding: 30px 34px 28px 40px;
    background: linear-gradient(155deg, rgba(20, 50, 89, 0.92) 0%, rgba(11, 27, 52, 0.88) 100%);
    border: 1px solid rgba(56, 189, 248, 0.36);
    box-shadow: 0 18px 42px rgba(2, 8, 23, 0.48);
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    overflow: hidden;
  }
  .metric-accent {
    position: absolute;
    left: 0;
    top: 22px;
    bottom: 22px;
    width: 7px;
    border-radius: 0 6px 6px 0;
    background: linear-gradient(180deg, #2dd4bf 0%, #38bdf8 60%, #fbbf24 100%);
  }
  .metric-eyebrow, .panel-eyebrow {
    font-size: 17px;
    font-weight: 700;
    letter-spacing: 0.12em;
    color: #7dd3fc;
    text-transform: uppercase;
  }
  .metric-value {
    font-weight: 900;
    line-height: 1.16;
    background: linear-gradient(95deg, #f0f9ff 0%, #5eead4 52%, #fde68a 100%);
    -webkit-background-clip: text;
    color: transparent;
    word-break: break-word;
    margin: 10px 0;
  }
  .metric-foot {
    display: flex;
    align-items: center;
    gap: 9px;
    font-size: 17px;
    color: #94a3b8;
  }
  .dot-ok {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: #34d399;
  }
  .points-card {
    position: relative;
    z-index: 2;
    flex: 1;
    border-radius: 22px;
    padding: 28px 34px;
    background: rgba(13, 30, 56, 0.78);
    border: 1px solid rgba(148, 163, 184, 0.22);
    box-shadow: 0 18px 42px rgba(2, 8, 23, 0.4);
    display: flex;
    flex-direction: column;
    gap: 18px;
  }
  .full-card {
    padding: 32px 40px;
  }
  .points-list {
    display: flex;
    flex-direction: column;
    justify-content: center;
    flex: 1;
    gap: 18px;
  }
  .point-row {
    display: flex;
    align-items: flex-start;
    gap: 18px;
    padding: 14px 18px;
    border-radius: 14px;
    background: rgba(15, 39, 72, 0.64);
    border: 1px solid rgba(56, 189, 248, 0.14);
  }
  .point-num {
    flex: 0 0 42px;
    height: 36px;
    border-radius: 10px;
    background: rgba(45, 212, 191, 0.16);
    border: 1px solid rgba(45, 212, 191, 0.36);
    color: #5eead4;
    font-size: 18px;
    font-weight: 800;
    display: flex;
    align-items: center;
    justify-content: center;
    margin-top: 2px;
  }
  .point-text {
    font-size: 25px;
    font-weight: 500;
    line-height: 1.42;
    color: #f1f5f9;
  }
  .quote-card {
    position: relative;
    z-index: 2;
    flex: 1;
    border-radius: 22px;
    padding: 30px 42px 26px 52px;
    background: rgba(13, 30, 56, 0.8);
    border: 1px solid rgba(56, 189, 248, 0.26);
    box-shadow: 0 18px 42px rgba(2, 8, 23, 0.42);
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    overflow: hidden;
  }
  .quote-mark {
    position: absolute;
    left: 20px;
    top: 6px;
    font-size: 72px;
    font-weight: 900;
    line-height: 1;
    color: rgba(56, 189, 248, 0.26);
  }
  .quote-body {
    position: relative;
    z-index: 1;
    font-size: 25px;
    line-height: 1.56;
    color: #e2e8f0;
    word-break: break-word;
  }
  .quote-foot {
    font-size: 17px;
    color: #7dd3fc;
    font-weight: 600;
  }
</style>
</head>
<body>
  <main class="stage">
    <div class="top-ribbon"></div>
    <header class="header">
      <div class="kicker-pill"><span class="kicker-dot"></span><span>${escapeHtml(options.kicker)}</span></div>
      <div class="source-chip"><span class="source-tag">来源</span><span>${escapeHtml(sourceBadge)}</span></div>
    </header>
    <h1 class="headline">${escapeHtml(options.headline)}</h1>
    ${bodyMarkup}
  </main>
</body>
</html>`
}
