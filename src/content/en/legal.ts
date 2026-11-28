import type { site as Site } from '#/config/site'

// 法务文案每次读取站点配置，确保品牌、保留期及隐私披露与实际开关一致。
export function legalEn(s: typeof Site) {
  const b = s.brandName
  const subs = s.subscriptionsEnabled && s.plans.length > 0
  const { uploadDays, outputDays } = s.retention
  const photoRetention = uploadDays > 0 ? `deleted automatically ${uploadDays} days after upload` : 'kept until you delete them'
  const videoRetention = outputDays > 0 ? `kept for ${outputDays} days after they finish` : 'kept until you delete them'
  const { ga4Id, googleTagId, cfBeaconToken, umamiWebsiteId, clarityId } = s.analytics
  const googleAnalyticsEnabled = Boolean(ga4Id || googleTagId)
  return {
  updated: '2026-10-21',
  privacy: {
    title: 'Privacy Policy',
    sections: [
      { h: 'What we collect', p: [`When you sign in we receive your name, email address and profile picture from Google. When you create a video we store the photo you upload and the video we generate. Payment details are handled by our payment partner; ${b} never sees your card number.`] },
      { h: 'How we use it', p: ['Your photo is used only to render the video you request. We use your email to operate your account, send receipts and service notices (such as when your video is ready or a report you filed is resolved) and answer support requests. We do not send marketing email. We do not sell personal data and do not use your photos to train models.'] },
      { h: 'Storage and retention', p: [`Files are stored with our infrastructure provider in encrypted form. Uploaded photos are ${photoRetention} and generated videos are ${videoRetention}, unless you delete them or your account sooner. Order and payment records are kept as required for tax and accounting. When you delete your account we keep only a one-way hash of your email address, so the same email cannot claim the sign-up bonus twice.`, 'A photo you pick before signing in or buying credits is kept only in your browser and cleared when a render starts. Drafts older than 24 hours are discarded when you return. A photo sent from your phone by QR code passes through our server: it is deleted as soon as it reaches your computer and scheduled for cleanup after one hour if not claimed; cleanup failures may delay deletion.'] },
      { h: 'Safety checks', p: ['Before a photo is used it may be checked by an automated content-safety classifier. The check runs only to enforce our rules, and its result is not used for anything else. Public forms are protected by a bot-detection service that may process your IP address and browser signals. Finished videos may be checked in the same way: a few still frames are taken from the video and sent to the classifier before the video is delivered, and a video that fails the check is not delivered and its credits are refunded.'] },
      {
        h: 'Cookies and analytics',
        p: [
          'The site uses a few cookies and similar browser storage that it needs to work, such as your sign-in session and your light or dark theme preference.',
          'We also set a first-party cookie (vt_attr, kept for 90 days) that records how you first and most recently reached us, such as a referring website or campaign link. We use it only to see which channels lead to sign-ups and purchases, and we do not share it with advertising networks.' +
            (googleAnalyticsEnabled || clarityId ? ' It is only set while analytics cookies are on, and turning them off deletes it.' : ''),
          googleAnalyticsEnabled || clarityId
            ? 'If you visit from the European Economic Area, the United Kingdom or Switzerland, or we cannot tell where you are visiting from, analytics cookies stay off until you accept them in the banner. Elsewhere they are on by default. Wherever you are, you can turn them on or off at any time under “Cookie settings” in the footer; turning them off deletes them.'
            : '',
          s.referralRewardCredits > 0
            ? 'If you open a friend’s invite link, we set a cookie (vt_ref, kept for up to 30 days and removed once you sign up) so the invite can be credited. To prevent abuse of invite rewards, we store a salted hash of your IP address with the invite, not the address itself. Neither of you can see the other’s account details.'
            : '',
          googleAnalyticsEnabled || cfBeaconToken || umamiWebsiteId || clarityId ? '' : 'We do not use third-party analytics or advertising cookies.',
          cfBeaconToken ? 'We count page views with Cloudflare Web Analytics, which does not use cookies or track you across websites.' : '',
          umamiWebsiteId
            ? 'We count visits with Umami, a cookie-free analytics tool loaded from our own domain. It does not set cookies or store your IP address; your IP address is only used to determine your country and to count unique visits.'
            : '',
          clarityId
            ? 'We use Microsoft Clarity to understand how visitors use the site through heatmaps and session recordings of clicks, scrolling and page changes. Text you type into forms is masked and not recorded. While analytics cookies are off, Clarity sets no cookies and cannot link one page view to the next; while they are on, it sets cookies (such as _clck and _clsk) to connect your visits. Microsoft processes this data, including your IP address and device information, on our behalf. Turning analytics cookies off under “Cookie settings” in the footer deletes these cookies.'
            : '',
          googleTagId
            ? 'We use Google Analytics to produce usage reports. The Google tag loads immediately, even while analytics cookies are off, and may send measurements without cookies. While analytics cookies are on, it sets cookies (such as _ga); Google processes your IP address and device information. Turning it off under “Cookie settings” in the footer updates consent and deletes these cookies. The tag remains loaded on the page.'
            : googleAnalyticsEnabled
            ? 'While analytics cookies are on, we also use Google Analytics. It sets cookies (such as _ga) and lets Google process your IP address and device information to produce usage reports for us. Google Analytics is not loaded until analytics consent is granted. Turning it off under “Cookie settings” in the footer updates consent and deletes these cookies. A tag that has already loaded remains on the page and may send measurements without cookies.'
            : '',
        ].filter(Boolean),
      },
      ...(s.share.enabled
        ? [
            {
              h: 'Shared videos',
              p: [
                'If you share a video, anyone with the link can watch it. The share page does not show your name or email and asks search engines not to index it. To make link previews, your browser takes a still frame from the video and we store it with the video. Stopping sharing or deleting the video disables the link and deletes that image; the link also stops working when the video expires or is removed after a report.',
              ],
            },
          ]
        : []),
      { h: 'Service providers', p: [`We rely on a small number of processors: cloud hosting, storage and email delivery, an AI rendering provider that processes your photo only for your request, a content-safety classifier, a payment provider acting as merchant of record${googleAnalyticsEnabled || cfBeaconToken || umamiWebsiteId || clarityId ? ', and the analytics services described above' : ''}.`] },
      { h: 'Children', p: [`${b} is not directed to children under 13 and requires users to be 18 or older. We do not knowingly collect personal data from children under 13. If we learn that we have, we delete it. Email ${s.supportEmail} if you believe a child has given us personal data.`] },
      { h: 'Your rights', p: [`You can download or delete your videos at any time. In Settings you can export a copy of your data as JSON or delete your account. For any other privacy request, email ${s.supportEmail}.`] },
    ],
  },
  terms: {
    title: 'Terms of Service',
    sections: [
      { h: 'Using the service', p: [`${b} lets you create short AI videos from a photo. You must be at least 18 years old, or the age of majority where you live, to use it.`] },
      { h: 'Your content and consent', p: ['Only upload photos of yourself or of adults who have given you permission. Do not upload photos of minors, celebrities or public figures, and do not use the service to harass, impersonate or deceive anyone. We may remove content and close accounts that break these rules.'] },
      { h: 'Generated videos', p: [`You may use the videos you create for personal and social media purposes. AI output can contain mistakes; review a video before sharing it. Videos are labelled as AI-generated: keep that label, say the video is AI-generated when you share it and never present it as real footage of an event.${s.aiMetadata.enabled ? ' Each video file also contains machine-readable AI metadata (an XMP label with the generator, model, creation time and a video ID, but no personal information); you can check a file on our Verify page.' : ''}`] },
      { h: 'Reports and removal', p: [`Anyone can report content through our report page. We review reports and remove content that breaks these terms or someone’s rights within ${s.takedownSlaHours} hours. Removed photos are blocked from being uploaded again, and accounts involved in serious or repeated violations may be closed without a refund of used credits.`] },
      {
        h: 'Credits and payments',
        p: [
          'Credit packs are one-time purchases. Credits have no cash value, and credits from packs do not expire while the service is operating. Payments are processed by our merchant-of-record partner, whose terms also apply.',
          subs
            ? 'Subscriptions renew automatically at the end of each billing period (monthly or yearly) at the price you subscribed at, until you cancel. You can cancel at any time under Billing in your account; cancellation takes effect at the end of the current period and you keep your plan until then. Subscription credits are added once a month (yearly plans receive them month by month), expire at the end of that month and do not roll over.'
            : '',
        ].filter(Boolean),
      },
      { h: 'Availability and liability', p: ['We work to keep the service available but provide it as is. To the extent permitted by law, our liability is limited to the amount you paid in the 12 months before a claim.'] },
      { h: 'Changes', p: ['We may update these terms. Continued use after an update means you accept the new terms.'] },
    ],
  },
  refund: {
    title: 'Refund Policy',
    sections: [
      { h: 'Failed renders', p: ['If a video fails to render, the credits are returned to your balance automatically. No action is needed.'] },
      { h: 'Unused credits', p: [`You can request a refund of a credit pack within 14 days of purchase if none of its credits have been used. Email ${s.supportEmail} with your order ID.`] },
      ...(subs
        ? [
            {
              h: 'Subscriptions',
              p: [
                `You can request a refund of a subscription payment within 14 days of the charge if none of its credits have been used. Email ${s.supportEmail} with the order ID from Billing. Refunded credits are removed from your balance.`,
                'Canceling stops future renewals. The current period is not refunded automatically, and you keep your plan until it ends.',
              ],
            },
          ]
        : []),
      { h: 'Quality issues', p: ['If a finished video is clearly broken (for example corrupted or missing the face), contact us with the video ID and we will restore the credits after review.'] },
      { h: 'How refunds are paid', p: ['Approved refunds go back to the original payment method through our payment partner and may take 5–10 business days to appear.'] },
    ],
  },
  }
}
