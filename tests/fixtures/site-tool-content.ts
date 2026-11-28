import type { Locale } from '../../src/config/site'
import type { Content } from '../../src/content/en'

/** 纯数据示例：文案工厂可调用，不引入首页组件、样式或浏览器依赖。 */
export function toolContent(base: Content, locale: Locale): Content {
  const zh = locale === 'zh'
  const title = zh ? '浏览器图片工具示例' : 'Browser image tool example'
  const description = zh ? '仅演示本地文件选择，不执行压缩，也不上传图片。' : 'A local file selection example; no compression or image upload.'
  const privacy = zh ? '本地图片隐私说明' : 'Local image privacy'
  const articles = { ...base.articles }
  for (const key of Object.keys(articles) as Array<keyof typeof articles>) {
    articles[key] = { ...articles[key], title: zh ? '本地工具示例说明' : 'Local tool example notes', description, intro: description, sections: [], faq: [] }
  }
  return {
    ...base,
    articles,
    meta: { ...base.meta, homeTitle: title, homeDescription: description, privacyDescription: privacy, ogImageAlt: title },
    hero: { ...base.hero, title, subtitle: description },
    generator: { ...base.generator, dropTitle: zh ? '选择本地图片' : 'Choose a local image' },
    homePageJsonLd: { '@context': 'https://schema.org', '@type': 'WebPage', name: title, description },
    homeAction: '/#local-tool',
    navigationLinks: [
      { href: '/#local-tool', label: zh ? '图片工具' : 'Image tool' },
      { href: '/guides', label: zh ? '工具说明' : 'Tool guides' },
      { href: '/pricing', label: zh ? '积分价格' : 'Credit pricing' },
    ],
    footerLinks: [{ href: '/#local-tool', label: zh ? '返回工具' : 'Back to the tool' }],
    guides: { ...base.guides, title: zh ? '工具使用说明' : 'Tool usage guides', intro: description },
    legal: {
      ...base.legal,
      privacy: { title: privacy, sections: [{ h: zh ? '本地文件' : 'Local files', p: [description] }] },
      terms: {
        title: zh ? '工具示例使用条款' : 'Tool example terms',
        sections: [{ h: zh ? '示例范围' : 'Example scope', p: [description] }],
      },
    },
  }
}
