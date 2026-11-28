import type { site as Site } from '#/config/site'
import type { ArticleKey } from '#/config/site'
import type { ArticleContent } from '../en'

/** 文章正文独立维护，页面、SEO与两种应用模式仍共享同一文案。 */
export function articlesEn(s: typeof Site) {
  const b = s.brandName
  const k = s.keyword
  return {
      trend: {
        title: `What is the ${k} trend?`,
        description: `Where the ${k} clip came from, why it spread and how to join in with an AI version of yourself.`,
        intro: `The ${k} clip is a short vertical dance video that turned into a template: people re-create the same routine, beat for beat, and post their own version.`,
        sections: [
          { h: 'Why it caught on', p: ['The routine is short, the timing is easy to recognise and the camera work is simple enough that the performer is always the focus. That makes every new version feel like a fresh take on the same joke.'] },
          { h: 'How people join in', p: ['Some learn the steps and film themselves. Others use AI to place themselves in the original clip, which keeps the exact timing and camera moves without filming anything.'] },
          { h: 'Do it with AI', p: [`With ${b} you upload one photo and receive a vertical video in which you perform the routine. Choose a short hook or the full length and share it straight away.`] },
        ],
      },
      howTo: {
        title: `How to make a ${k} AI video`,
        description: `A step-by-step guide to making your own ${k} video from a single photo.`,
        intro: `You can create your own ${k} video in about five minutes. Here is the full process and a few tips for the best result.`,
        sections: [
          { h: '1. Pick the right photo', p: ['Choose a recent, sharp photo of one person looking at the camera. Even daylight works best. Avoid sunglasses, hats that cover the face and beauty filters.'] },
          {
            h: '2. Upload and choose a length',
            p: ['Sign in, drop the photo into the generator and pick a length. Shorter clips render faster and cost fewer credits; the full version follows the complete routine.'],
            table: { head: ['Length', 'Credits'], rows: s.durations.map((d) => [`${d.seconds} seconds`, String(d.credits)]) },
          },
          { h: '3. Confirm consent and generate', p: ['Tick the consent box to confirm the photo is yours or that you have permission, then start the render. You can leave the page while it works.'] },
          { h: '4. Download and share', p: ['When the video is ready, download the MP4 from the generator or from My videos and post it wherever you like.'] },
        ],
        faq: [
          { q: `How long does a ${k} AI video take to make?`, a: `Most videos finish in 2–8 minutes depending on length and queue. You can close the page while it renders; finished videos wait in My videos.` },
          { q: 'How many credits does a video cost?', a: `Each second of video costs one credit, so ${s.durations.map((d) => `${d.seconds} seconds is ${d.credits} credits`).join(', ')}. Credits are refunded automatically if a render fails.` },
          { q: 'Which photo gives the best result?', a: 'A recent, sharp photo of one person facing the camera in even light. Avoid sunglasses, hats that cover the face and beauty filters.' },
        ],
      },
    } satisfies Record<ArticleKey, ArticleContent>
}
