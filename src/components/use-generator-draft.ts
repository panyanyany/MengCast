import { useEffect, useRef } from 'react'
import { STYLES, site } from '#/config/site'
import { clearDraft, loadDraft, saveDraft } from '#/lib/photo-draft'

type Photo = { file: File; previewUrl: string; uploadId: string | null }
type Options = {
  ownerId: string | null; ready: boolean; isCurrent(): boolean
  photo: Photo | null; styleId: string; durationId: string; consent: boolean
  setPhoto(photo: Photo): void; selectStyle(id: string): void
  setDurationId(id: string): void; setConsent(value: boolean): void
}

/** 草稿只在身份已确定后恢复；访客可交给登录账号，已登录草稿不能交给另一账号。 */
export function useGeneratorDraft(options: Options) {
  const latest = useRef(options)
  latest.current = options
  const restored = useRef(false)
  const last = useRef<{ file: File; styleId: string; durationId: string; consent: boolean } | null>(null)
  const cleared = useRef<File | null>(null)
  useEffect(() => {
    if (!options.ready || restored.current) return
    let cancelled = false
    void loadDraft().then(async draft => {
      const o = latest.current
      if (cancelled || !o.isCurrent()) return
      restored.current = true
      if (!draft || o.photo) return
      if (draft.ownerId && draft.ownerId !== o.ownerId) { await clearDraft(); return }
      const file = new File([draft.file], draft.name, { type: draft.type })
      const styleId = STYLES.some(s => s.id === draft.styleId) ? draft.styleId : o.styleId
      const durationId = site.durations.some(d => d.id === draft.durationId) ? draft.durationId : o.durationId
      // 访客草稿在首次登录后归当前账号，后续换号不能再把它当匿名草稿接走。
      if (o.ownerId && !draft.ownerId) void saveDraft({ ...draft,ownerId: o.ownerId })
      last.current = { file, styleId, durationId, consent: draft.consent }
      o.setPhoto({ file, previewUrl: URL.createObjectURL(file), uploadId: null })
      o.selectStyle(styleId); o.setDurationId(durationId); o.setConsent(draft.consent === true)
    })
    return () => { cancelled = true }
  }, [options.ready])
  useEffect(() => {
    const { photo, styleId, durationId, consent, ownerId, isCurrent, ready } = options
    if (!ready || !photo || !isCurrent() || cleared.current === photo.file) return
    const previous = last.current
    if (previous && previous.file === photo.file && previous.styleId === styleId && previous.durationId === durationId && previous.consent === consent) return
    last.current = { file: photo.file, styleId, durationId, consent }
    void saveDraft({ file: photo.file, name: photo.file.name, type: photo.file.type, ownerId, styleId, durationId, consent })
  }, [options])
  /** 生成已准入后清除，不因后续渲染重新保存同一照片。 */
  return () => { cleared.current = latest.current.photo?.file ?? null; void clearDraft() }
}
