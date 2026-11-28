import { Sparkles } from 'lucide-react'
import type { Style } from '#/config/site'
import type { ArticleTable } from '#/content/en'
import { useContent } from '#/lib/i18n'
import { VideoCard } from './VideoCard'

/** 风格示例只展示媒体，不依赖后端或生成入口。 */
export function ArticleStyleDemo({ style }: { style: Style }) {
  const c = useContent()
  return (
    <section className="mt-8" aria-labelledby="style-demo" data-testid="article-style-demo">
      <h2 id="style-demo" className="mb-4 font-display text-2xl">{c.guides.styleDemo}</h2>
      <div className="mx-auto grid max-w-md grid-cols-3 gap-3 sm:gap-4">
        <VideoCard video={style.examples.original.video} poster={style.examples.original.poster} label={c.hero.original} credit={style.examples.original.credit} />
        {style.examples.aiVersions.map(v => (
          <VideoCard key={v.video} video={v.video} poster={v.poster} credit={v.credit}
            label={<><Sparkles className="size-3" /> {c.hero.aiVersion}</>} />
        ))}
      </div>
    </section>
  )
}

/** 表格保留列标题及首列行标题，窄屏只滚动表格。 */
export function ArticleTableView({ table }: { table: ArticleTable }) {
  return (
    <div className="my-6 overflow-x-auto">
      <table>
        <thead>
          <tr>{table.head.map(cell => <th key={cell} scope="col">{cell}</th>)}</tr>
        </thead>
        <tbody>
          {table.rows.map(row => (
            <tr key={row[0]}>
              {row.map((cell, i) => i === 0
                ? <th key={i} scope="row">{cell}</th>
                : <td key={i}>{cell}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
