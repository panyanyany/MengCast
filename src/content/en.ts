import type { ArticleKey, site as Site } from '#/config/site'
import { accountEn } from './en/account'
import { articlesEn } from './en/articles'
import { legalEn } from './en/legal'
type S = typeof Site
type StyleId = S['styles'][number]['id']
type StyleCopy = { name: string; tagline: string }
// faq 可选：有就在正文后渲染折叠问答，并输出 FAQPage 结构化数据；文章段落可选表格，渲染在该段文字之后，第一列作为行标题。
export type ArticleTable = { head: string[]; rows: string[][] }
export type ArticleContent = { title: string; description: string; intro: string; sections: Array<{ h: string; p: string[]; table?: ArticleTable }>; faq?: Array<{ q: string; a: string }> }
// FAQ 答案可附一条文章链接；锚文本用与文章标题不同的长尾词
type FaqItem = { q: string; a: string; guide?: { article: ArticleKey; label: string } }
// 首页可选转化区块，设为 null 就不渲染。痛点只写不用本站时的麻烦，不提产品；对比逐行写“自己做”和“用本站”，不承诺生成效果
type ProblemBlock = { eyebrow: string; title: string; items: Array<{ title: string; body: string }> }
type WithWithoutBlock = { eyebrow: string; title: string; without: string; with: string; rows: Array<{ without: string; with: string }> }
export function en(s: S) {
  const k = s.keyword
  // 是否在卖订阅（site.subscriptionsEnabled 且有套餐），决定订阅相关文案是否出现
  const subs = s.subscriptionsEnabled && s.plans.length > 0
  const b = s.brandName
  const { ga4Id, googleTagId, clarityId } = s.analytics
  const googleAnalyticsEnabled = Boolean(ga4Id || googleTagId)
  const { uploadDays, outputDays } = s.retention
  const photoRetention = uploadDays > 0 ? `deleted automatically ${uploadDays} days after upload` : 'kept until you delete them'
  const videoRetention = outputDays > 0 ? `kept for ${outputDays} days after they finish` : 'kept until you delete them'
  // 每种风格的展示名和一句话介绍；site.styles 加风格时这里补一项（缺了 typecheck 报错），zh.ts 同
  const styles: Record<StyleId, StyleCopy> = {
    'mengcast-v1': { name: k, tagline: 'The original routine, beat for beat.' },
  }
  return {
    styles,
    meta: {
      // 首页 title 不加品牌后缀：品牌通常已含关键词，控制在 60 字符内（seo:check 会校验）
      homeTitle: `${k} AI Video Generator from One Photo`,
      homeDescription: `Upload one photo and get your own ${k} video in minutes. Same choreography, same framing, starring you. ${subs ? 'Buy credits once or subscribe monthly.' : 'Pay per video with credits that never expire.'}`,
      pricingTitle: `Pricing – ${b}`,
      pricingDescription: subs
        ? `Credit packs and monthly or yearly plans for ${k} AI videos. Pack credits never expire, cancel a plan anytime, failed renders are refunded automatically.`
        : `Simple credit packs for ${k} AI videos. Pay once, credits never expire, failed renders are refunded automatically.`,
      contactTitle: `Contact – ${b}`,
      contactDescription: `Questions about billing, refunds, a failed render or partnerships? Reach the ${b} team, we usually reply within one business day.`,
      signInTitle: `Sign in – ${b}`,
      dashboardTitle: `My videos – ${b}`,
      privacyDescription: `How ${b} collects, uses and protects the photos, videos and account data behind your ${k} AI videos.`,
      termsDescription: `The rules for creating ${k} AI videos with ${b}: consent, acceptable use, credits and liability.`,
      refundDescription: `When ${b} returns credits or refunds a credit pack, and how long refunds take to arrive.`,
      reportTitle: `Report content – ${b}`,
      reportDescription: `Report a ${b} video that shows you without consent, involves a minor or infringes your rights. We review every report within ${s.takedownSlaHours} hours.`,
      verifyTitle: `Verify a Video – Made with ${b}?`,
      verifyDescription: `Check whether a video was made with ${b}. Choose the file and we read its AI label in your browser; the file is never uploaded.`,
      ogImageAlt: `${b}: turn one photo into your own ${k} video`,
      breadcrumbHome: 'Home',
    },
    alt: {
      inputPhoto: `Example input photo for a ${k} AI video`,
    },
    nav: {
      features: 'Features',
      examples: 'Examples',
      pricing: 'Pricing',
      signIn: 'Sign in',
      dashboard: 'My videos',
      billing: 'Billing',
      settings: 'Settings',
      admin: 'Admin',
      signOut: 'Sign out',
      language: 'Language',
      toggleTheme: 'Toggle theme',
      credits: (n: number) => `${n} credits`,
      menu: 'Menu',
    },
    hero: {
      title: `${k} AI Video Generator`,
      subtitle: `Turn a single selfie into your own take on the ${k} clip. We keep the choreography, timing and framing of the original and cast you as the lead.`,
      badge: `Trending on ${s.trendPlatform}`,
      original: 'Original',
      aiVersion: 'AI version',
      chips: ['Same choreography', 'Same framing', 'You as the lead'],
      creditNote: 'Sample clips are placeholders made for this demo.',
    },
    generator: {
      // 只给读屏用（sr-only），不放关键词，避免隐藏文字堆词
      title: 'Create your video',
      stepPhoto: 'Your photo',
      dropTitle: 'Drop a photo or click to upload',
      dropHint: 'JPG, PNG or WebP · up to 10 MB',
      guidance: 'Best results: one person, facing the camera, even lighting, head and shoulders visible. Avoid sunglasses, masks and heavy filters.',
      change: 'Change photo',
      uploading: 'Uploading…',
      uploaded: 'Photo ready',
      stepStyle: 'Dance style',
      stepLength: 'Length',
      seconds: (n: number) => `${n} s`,
      full: 'full',
      creditsLabel: (n: number) => `${n} credits`,
      consent: 'This photo is of me, or I have permission from the person in it. They are 18 or older and not a celebrity or public figure.',
      ctaSignUp: 'Sign up free and start',
      ctaGenerate: (n: number) => `Generate video · ${n} credits`,
      ctaBuy: 'Get credits to generate',
      ctaBuyPack: (credits: number, price: string) => `Get ${credits} credits · ${price}`,
      seePacks: 'See all packs',
      balance: (n: number) => `Balance: ${n} credits`,
      needMore: (n: number) => `You need ${n} more credits for this length.`,
      needPhoto: 'Add a photo first.',
      needConsent: 'Please confirm the consent box.',
      queued: 'In the queue…',
      processing: 'Rendering your video. This usually takes a few minutes; you can leave this page.',
      succeeded: 'Your video is ready',
      failed: 'This render failed.',
      refunded: 'The credits have been returned to your balance.',
      download: 'Download MP4',
      viewAll: 'Open My videos',
      makeAnother: 'Make another',
      aiNotice: 'This video is AI-generated. Keep the label and say it is AI when you share it.',
      expiresOn: (date: string) => `Download it before ${date}. Videos are deleted automatically after that.`,
      draftKept: 'Your photo and choices are kept while you sign in.',
      guestPrice: (credits: number, price: string) => `This video uses ${credits} credits · packs from ${price}`,
      phoneOpen: 'Photo on your phone? Scan to upload',
      phoneTitle: 'Upload from your phone',
      phoneHelp: 'Point your phone camera at the code and open the link, then pick or take a photo. No sign-in needed on your phone.',
      phoneWaiting: 'Waiting for your photo…',
      phoneExpiresIn: (time: string) => `Code expires in ${time}`,
      phoneExpired: 'This code has expired.',
      phoneRenew: 'Get a new code',
      phoneCancel: 'Cancel',
      phoneLinkLabel: 'Or open this link on your phone',
    },
    phoneUpload: {
      title: 'Upload from your phone',
      noToken: 'Scan the code shown on your computer to start.',
      choose: 'Choose or take a photo',
      uploading: 'Sending to your computer…',
      done: 'Photo sent to your computer. You can close this page.',
    },
    madeWith: {
      eyebrow: `Made with ${b}`,
      title: 'One photo in, one finished clip out',
      body: 'No editing timeline, no green screen. Upload a clear photo, choose a length and the render keeps every beat of the original routine.',
      photoLabel: 'Uploaded photo',
      resultLabel: 'Generated clip',
    },
    problem: {
      eyebrow: 'The catch',
      title: `Joining the ${k} trend is harder than it looks`,
      items: [
        { title: 'You have to learn the routine', body: 'Getting every move right takes real practice, and nerves still show once the camera is rolling.' },
        { title: 'Someone has to film it', body: 'You need a friend or a tripod, plus a background that matches the framing of the original.' },
        { title: 'The timing is unforgiving', body: 'Half a beat late looks obvious next to the original, so it turns into take after take.' },
      ],
    } as ProblemBlock | null,
    withWithout: {
      eyebrow: 'Side by side',
      title: `Filming it yourself vs. using ${b}`,
      without: 'Filming it yourself',
      with: `With ${b}`,
      rows: [
        { without: 'Learn the choreography first', with: 'No dancing needed, one photo is enough' },
        { without: 'Find a friend or set up a tripod', with: 'No camera setup' },
        { without: 'Retake until the timing lines up', with: 'Timing follows the original clip' },
        { without: 'Edit and export on your phone', with: 'Download a finished MP4' },
      ],
    } as WithWithoutBlock | null,
    // 首页关键词区块（one-page SEO）：H2 带关键词，上新词时按趋势本身重写 whatIs
    howTo: {
      eyebrow: 'How it works',
      title: `How to make a ${k} AI video in 3 steps`,
      steps: [
        { title: 'Upload one clear photo', body: 'One person, facing the camera, in even light. JPG, PNG or WebP up to 10 MB.' },
        { title: 'Choose a length', body: 'Take a short hook or the full routine. One credit covers one second of video.' },
        { title: 'Generate and download', body: 'The render finishes in a few minutes. Download the MP4 without a watermark and post it anywhere.' },
      ],
      cta: 'Start with your photo',
      guide: 'Read the step-by-step guide',
    },
    whatIs: {
      eyebrow: 'About the trend',
      title: `What is ${k}?`,
      paragraphs: [
        `${k} is a short vertical clip that people re-create with their own face and style. The routine is quick, the beat is easy to recognise and the camera stays on a single performer, so every new version instantly reads as part of the trend.`,
        `${b} is an AI dance video generator built around that one clip. Instead of learning the steps and filming, you upload a single photo and the model renders you performing the original routine with the same timing and framing.`,
      ],
      guide: `Read the full ${k} trend guide`,
    },
    features: {
      eyebrow: 'Features',
      title: `Everything you need for a ${k} clip`,
      items: [
        { title: 'One photo is enough', body: 'A single clear selfie is all the model needs to rebuild you inside the routine.' },
        { title: 'Faithful motion', body: 'Every step, pause and camera move follows the reference clip frame by frame.' },
        { title: 'Vertical and ready to post', body: `Exports in ${s.template.aspectRatio} so it drops straight into Reels, Shorts or ${s.trendPlatform}.` },
        { title: 'Pick your length', body: 'Grab a short hook or the full routine. You only pay for the seconds you render.' },
        { title: 'Private by default', body: `Uploads are stored privately, used only for your render and ${photoRetention}.` },
        {
          title: 'Fair billing',
          body: subs
            ? 'Credit packs never expire and plans can be canceled anytime. If a render fails, the credits go straight back to your balance.'
            : 'Credits never expire. If a render fails, the credits go straight back to your balance.',
        },
      ],
    },
    ideas: {
      eyebrow: 'Ideas',
      title: 'What people make with it',
      items: [
        { title: 'Surprise the group chat', body: 'Drop yourself into the routine and send it before anyone else jumps on the trend.' },
        { title: 'Birthday shout-outs', body: 'Use a friend’s photo (with their OK) and turn it into a dance-floor greeting card.' },
        { title: 'Creator content in minutes', body: 'Ride the trend on your channel without filming, lighting or learning the steps.' },
      ],
      cta: 'Try it with your photo',
    },
    pricing: {
      eyebrow: 'Pricing',
      title: subs ? 'Pay as you go, or subscribe' : 'Pay once, use whenever',
      subtitle: subs
        ? '1 credit = 1 second of video. Buy a pack that never expires, or subscribe for a fresh allowance every month.'
        : '1 credit = 1 second of video. No subscription, no expiry.',
      popular: 'Most popular',
      // 锚定价（site.packages[].anchorPriceCents）的划线原价和折扣
      was: 'Regular price',
      save: (percent: number) => `Save ${percent}%`,
      buy: 'Buy credits',
      buying: 'Opening checkout…',
      // 后台“暂停收款”打开时代替购买按钮和价格说明
      paused: 'Payments opening soon',
      pausedNote: 'We’re finishing setup with our payment partner, so purchases aren’t open yet. Check back soon.',
      credits: (n: number) => `${n} credits`,
      makes: (items: { videos: number; seconds: number }[]) =>
        `Makes ${items.map((i) => `${i.videos} × ${i.seconds}s`).join(' or ')} ${items.length === 1 && items[0]!.videos === 1 ? 'video' : 'videos'}`,
      bullets: ['Credits never expire', 'All video lengths', 'HD MP4 download, no watermark', 'Automatic refund on failed renders'],
      note: 'Prices in USD. Taxes are calculated at checkout by our payment partner.',
      // 价格页底部的教程链接
      guide: `Before you buy: how to get a great ${k} video`,
      packages: {
        starter: { name: 'Starter', tagline: 'Try the trend' },
        party: { name: 'Party', tagline: 'For you and your friends' },
        squad: { name: 'Squad', tagline: 'For creators and teams' },
      } as Record<string, { name: string; tagline: string }>,
      // 订阅套餐（site.plans）
      plansTitle: 'Subscriptions',
      plansBody: 'Credits are added at the start of every month of your plan and expire when that month ends. Cancel anytime and keep your plan until the period ends.',
      packsTitle: 'Credit packs',
      perMonth: '/ month',
      perYear: '/ year',
      monthlyCredits: (n: number) => `${n} credits every month`,
      yearlyMonthly: (price: string) => `${price} / month, billed yearly`,
      subscribe: 'Subscribe',
      planBullets: ['Credits refresh every month', 'All video lengths', 'HD MP4 download, no watermark', 'Cancel anytime'],
      plans: {
        monthly: { name: 'Monthly', tagline: 'Flexible, cancel anytime' },
        yearly: { name: 'Yearly', tagline: 'Best value for regular creators' },
      } as Record<string, { name: string; tagline: string }>,
      renewalNote: 'Subscriptions renew automatically at the price shown until you cancel. Unused monthly credits do not roll over.',
    },
    faq: {
      title: 'Questions, answered',
      body: 'Still unsure? Our team replies within one business day.',
      cta: 'Contact support',
      items: [
        {
          q: `What is ${b}?`,
          a: `${b} is an online tool that recreates the ${k} video with you as the performer, using just one photo.`,
          guide: { article: 'trend', label: `Where the ${k} clip came from` },
        },
        {
          q: 'Which photo works best?',
          a: 'A recent photo of one person facing the camera, with even light and the head and shoulders in frame. Group shots, sunglasses and strong filters lower the quality.',
          guide: { article: 'howTo', label: `Photo tips for a better ${k} AI video` },
        },
        { q: 'How long does a render take?', a: 'Most videos finish in 2–8 minutes depending on length and queue. You can close the page; finished videos wait in My videos.' },
        {
          q: 'How do credits work?',
          a: subs
            ? 'Each second of video costs one credit. Credits from packs never expire; subscription credits are added every month and expire at the end of that month. Renders use the credits that expire soonest first, and credits are refunded automatically if a render fails.'
            : 'Each second of video costs one credit. Credits are bought in packs, never expire and are refunded automatically if a render fails.',
        },
        ...(subs
          ? [{ q: 'How do I cancel my subscription?', a: 'Open My account → Billing and choose Cancel renewal. You won’t be charged again, and your plan and credits stay available until the end of the current period.' }]
          : []),
        { q: 'Can I use someone else’s photo?', a: 'Only with their permission, and never photos of minors, celebrities or public figures. Accounts that break this rule are closed.' },
        { q: 'What happens to my photos?', a: `Uploads are private, used only to make your video and ${photoRetention}. Finished videos are ${videoRetention}. Deleting your account removes everything right away.` },
      ] as FaqItem[],
    },
    finalCta: {
      title: `Your ${k} moment is one photo away`,
      body: 'Upload a selfie, pick a length and watch yourself take the lead.',
      cta: 'Create my video',
    },
    footer: {
      statement: `${b} is an independent project and is not affiliated with ${s.trendPlatform} or the creators of the original trend.`,
      resources: 'Resources',
      legal: 'Legal',
      contact: 'Contact',
      privacy: 'Privacy Policy',
      terms: 'Terms of Service',
      refund: 'Refund Policy',
      report: 'Report content',
      verify: 'Verify a video',
      rights: `© ${new Date().getFullYear()} ${b}. All rights reserved.`,
      // 页脚“问问 AI”：llms.txt 链接 + 几个带预填提问的 AI 按钮
      agentDocs: 'AI & agent docs',
      askAi: `See what ChatGPT, Claude, Perplexity, Gemini or Grok say about ${b}.`,
      askAiLabel: (ai: string) => `Ask ${ai} about ${b}`,
      askAiPrompt: (url: string, llms: string) => `What is ${b} (${url})? Summarize what it does, how pricing works and who it is for. Site summary for AI: ${llms}`,
    },
    support: { label: 'Help & support' },
    // 统计同意横幅：配置了 Google tag、GA4 或 Clarity 时出现；bodyOptOut 用于默认开启统计 Cookie 的地区（从页脚打开时）
    consent: {
      title: 'Analytics cookies',
      body: (clarityId
        ? `We use ${googleAnalyticsEnabled ? 'Google Analytics, ' : ''}Microsoft Clarity session recordings and a first-party referral cookie to see how the site is used. Until you accept, Clarity records without cookies and nothing else is set; change it any time under “Cookie settings”.`
        : 'We use Google Analytics and a first-party referral cookie to see how the site is used. Nothing is set unless you accept; change it any time under “Cookie settings”.') + (googleTagId ? ' The Google tag loads immediately and may send measurements without cookies before you accept or after you reject.' : ''),
      bodyOptOut: (clarityId
        ? `Analytics cookies are on by default in your region. We use ${googleAnalyticsEnabled ? 'Google Analytics, ' : ''}Microsoft Clarity session recordings and a first-party referral cookie to see how the site is used. Choose “Reject” to turn them off; Clarity then records without cookies.`
        : 'Analytics cookies are on by default in your region. We use Google Analytics and a first-party referral cookie to see how the site is used. Choose “Reject” to turn them off.') + (googleTagId ? ' The Google tag loads immediately and may send measurements without cookies before you accept or after you reject.' : ''),
      learnMore: 'Privacy Policy',
      accept: 'Accept',
      reject: 'Reject',
      settings: 'Cookie settings',
      // × 只收起本次，不记录选择
      dismiss: 'Dismiss',
    },
    ...accountEn(s),
    checkout: {
      successTitle: 'Payment received',
      pendingTitle: 'Confirming your payment…',
      pendingBody: 'This usually takes a few seconds. You can keep this tab open.',
      failedTitle: 'Payment was not completed',
      failedBody: 'No charge was made. You can try again from the pricing page.',
      added: (n: number) => `${n} credits were added to your balance.`,
      slowBody: 'Still waiting for the payment provider. Credits will appear automatically; if they don’t within an hour, contact support with your order ID.',
      orderId: 'Order ID',
      start: 'Start creating',
      backToPricing: 'Back to pricing',
      mockTitle: 'Test checkout',
      mockBody: 'This is the local mock payment provider. Nothing is charged.',
      mockPay: 'Simulate successful payment',
      mockFail: 'Simulate failed payment',
    },
    contact: {
      title: 'Contact us',
      body: `Write to ${s.supportEmail} or use the form below. Include your order ID for billing questions.`,
      email: 'Your email',
      topic: 'Topic',
      topics: { general: 'General', billing: 'Billing', bug: 'Bug report', partnership: 'Partnership' } as Record<string, string>,
      message: 'Message',
      send: 'Send message',
      sent: 'Thanks! We’ll get back to you soon.',
      guides: `Photo tips and trend background: browse the ${k} guides`,
    },
    verify: {
      title: 'Verify a video',
      body: `Check whether a video was made with ${b}. Every video we generate carries a machine-readable AI label in its file metadata. Choose a file and your browser looks for that label, then we confirm it against our records. The file is read on your device and is never uploaded.`,
      choose: 'Choose a video file',
      checking: 'Checking…',
      foundTitle: `Made with ${b}`,
      foundBody: 'This video carries our AI label and the label matches a video we generated.',
      foundByIdBody: 'This ID matches a video we generated. Choose the file to check that it carries our label.',
      fields: { generator: 'Generator', model: 'Model', created: 'Created', id: 'Video ID' },
      notFoundTitle: 'No matching record',
      notFoundBody: 'The label points to a video we have no record of. It may have been deleted, or the label may have been copied from another file.',
      noMarkerTitle: 'No AI label found',
      noMarkerBody: `We did not find a ${b} AI label in this file. Videos that a platform re-compressed or re-uploaded usually lose their metadata, so this does not prove the video is real or made by someone else.`,
      readError: 'We could not read this file. Choose an MP4 video.',
      lookupError: 'We could not reach our records right now. Please try again in a minute.',
      caveat: 'The label is metadata: it can be removed, and it can be copied onto another file. A match shows the label belongs to a real generation, not that the pictures are unchanged.',
    },
    report: {
      title: 'Report content or request removal',
      body: `If a video made with ${b} shows you without your consent, involves a minor, impersonates someone or infringes your rights, tell us here. A person reviews every report and qualifying content is removed within ${s.takedownSlaHours} hours. Removed photos are blocked from being uploaded again.`,
      name: 'Your full name',
      signature: 'Electronic signature (type your full name)',
      email: 'Email we can reach you at',
      contentRef: 'Where is the content?',
      contentRefHint: 'Paste a link or the file name (downloaded files contain an ID such as gen_…), or describe where you saw it.',
      reason: 'Reason',
      reasons: {
        intimate: 'Intimate or sexual content without consent',
        impersonation: 'Impersonation or a deceptive deepfake',
        minor: 'It shows a minor',
        copyright: 'Copyright or trademark',
        other: 'Something else',
      } as Record<string, string>,
      details: 'Details (optional)',
      isDepicted: 'I am the person shown, or I am authorised to act on their behalf.',
      attest: 'I believe in good faith that this content was made or shared without the consent of the person shown, and the information in this report is accurate.',
      submit: 'Send report',
      sent: (id: string) => `Report received. Your reference is ${id}. We may contact you at the email above if we need more information.`,
      urgent: 'If someone is in immediate danger, contact local emergency services. Child sexual abuse material should also be reported to the NCMEC CyberTipline or your national hotline.',
      cybertip: 'NCMEC CyberTipline',
    },
    // 成片公开分享页 /v/<id>
    share: {
      title: `An AI video made with ${b}`,
      goneTitle: `Video unavailable – ${b}`,
      description: `Watch this AI-generated ${k} video, then turn one photo into your own.`,
      heading: `Made with ${b}`,
      body: `This ${k} video was generated by AI from a single photo. Upload yours to make your own.`,
      disclosure: 'This video is AI-generated and does not show real events.',
      cta: 'Make your own',
      reportPrompt: 'Shows you without consent or breaks our rules?',
      report: 'Report this video',
      gone: { missing: 'This link doesn’t work', expired: 'This video has expired', removed: 'This video was removed' },
      goneBody: 'The video may have been deleted or expired, or its owner stopped sharing it.',
    },
    common: {
      loading: 'Loading…',
      retry: 'Try again',
      // 首次故障与保留旧数据的刷新故障分开，供会话及业务页面共用。
      loadFailed: `Couldn’t load data from ${b}. Try again.`,
      refreshFailed: 'Couldn’t refresh. Previously loaded data for this account is still shown.',
      staleData: 'This data may be out of date.',
      submitPaused: 'Actions that need the server are paused until the connection recovers.',
      home: 'Back to home',
      notFoundTitle: 'Page not found',
      notFoundBody: 'The page you are looking for does not exist or has moved.',
      errorTitle: 'Something went wrong',
      errorBody: `Please try again. If it keeps happening, email ${s.supportEmail}.`,
      errorRef: (id: string) => `Error ID: ${id} (include it when you contact us)`,
      signInRequired: 'Please sign in to continue.',
      lastUpdated: 'Last updated',
      aiGenerated: 'AI-generated',
      breadcrumb: 'Breadcrumb',
      maintenance: 'We’re doing some maintenance. New videos and purchases are paused for a short while; your videos and credits are safe.',
    },
    // 文章列表页 /guides
    guides: {
      nav: 'Guides',
      title: `${k} guides`,
      metaTitle: `${k} AI Video Guides – ${b}`,
      description: `Guides to the ${k} trend and to making your own ${k} AI video: where it came from, which photos work best and step-by-step tips.`,
      intro: `Background on the ${k} trend and practical tips for turning one photo into a ${k} AI video.`,
      related: 'Related guides',
      styleDemo: `See the ${k} routine in action`,
      faqTitle: 'FAQ',
    },
    errors: {
      unauthorized: 'Please sign in first.',
      insufficient_credits: 'Not enough credits for this length.',
      invalid_code: 'This code is invalid or has expired.',
      code_used_up: 'This code has been fully redeemed.',
      already_redeemed: 'You have already redeemed this code.',
      too_many_active_jobs: 'You already have 3 videos rendering. Please wait for one to finish.',
      maintenance: 'We’re doing some maintenance. Please try again in a little while.',
      checkout_paused: 'Payments aren’t open yet. Please check back soon.',
      daily_limit: 'We’ve hit today’s rendering capacity. Please try again tomorrow; your credits were not used.',
      rate_limited: 'Too many requests. Please wait a minute and try again.',
      file_too_large: 'That file is larger than 10 MB.',
      length_required: 'Your browser sent the file in a way we can’t accept. Please try again in another browser.',
      unsupported_file_type: 'Please upload a JPG, PNG or WebP image.',
      invalid_upload: 'Please upload the photo again.',
      invalid_style: 'That dance style isn’t available. Please pick another one.',
      queue_unavailable: 'Our render queue is busy. Your credits were returned; please try again.',
      payment_not_configured: 'Payments are not available right now.',
      payment_provider_error: 'The payment provider did not respond. Please try again.',
      invalid_email: 'Please enter a valid email address.',
      invalid_message: 'Please write between 10 and 5000 characters.',
      generation_in_progress: 'This video is still rendering.',
      google_not_configured: 'Google sign-in is not configured.',
      oauth_state: 'Sign-in expired. Please try again.',
      oauth_failed: 'Google sign-in failed. Please try again.',
      network_error: 'Network error. Check your connection and try again.',
      invalid_response: 'The server returned an invalid response. Try again.',
      content_rejected: 'This photo can’t be used. Choose a different photo that follows our content rules.',
      moderation_unavailable: 'We couldn’t check this photo right now. Please try again in a minute.',
      moderation_not_configured: 'Uploads are temporarily unavailable.',
      captcha_required: 'Please complete the verification.',
      captcha_failed: 'Verification failed. Please try again.',
      captcha_unavailable: 'The verification service is unavailable. Please try again.',
      captcha_not_configured: `Verification is not available. Please email ${s.supportEmail} instead.`,
      media_expired: 'This video has expired and was deleted.',
      subscription_exists: 'You already have an active subscription. Manage it under My account → Billing.',
      subscription_active: 'Cancel your subscription renewal under Billing before deleting your account.',
      subscription_not_found: 'No active subscription was found.',
      subscription_resume_in_portal: 'Open Manage payment to resume your plan.',
      subscription_portal_unsupported: 'Payment management isn’t available for this subscription. Please contact support.',
      subscription_cancel_unsupported: 'This subscription can’t be canceled here. Please contact support.',
      media_removed: 'This video was removed after a content report.',
      share_rejected: 'This video can’t be shared publicly because it didn’t pass our content check.',
      invalid_report: 'Please fill in every required field, sign and confirm the statement.',
      consent_required: 'Please confirm the consent box before generating.',
      not_found: 'We couldn’t find that. It may belong to a different account.',
      handoff_expired: 'This code has expired. Get a new one on your computer.',
      handoff_used: 'A photo was already sent with this code.',
      internal_error: 'Unexpected error. Please try again.',
      account_disabled: `This account has been disabled. Email ${s.supportEmail} if you think this is a mistake.`,
      account_conflict: `This email is linked to a different Google account. Sign in with that account, or email ${s.supportEmail} for help.`,
    } as Record<string, string>,
    legal: legalEn(s),
    articles: articlesEn(s),
  }
}
// 文案只携带可序列化的站点数据；UI 入口独立放在 site-ui.tsx，避免构建与后端引入组件。
export type Content = ReturnType<typeof en> & {
  homePageJsonLd?: Record<string, unknown>
  navigationLinks?: Array<{ href: string; label: string }>
  footerLinks?: Array<{ href: string; label: string }>
  homeAction?: string
}
