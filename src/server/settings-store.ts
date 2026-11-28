export interface SettingRow {
  key: string
  value: string
}

export interface SettingOverride {
  key: string
  updatedAt: string
  updatedBy: string | null
}

/** 设置读取保留原始 TEXT；解析和默认值由设置服务统一决定。 */
export interface SettingsStore {
  readRevision(): Promise<string>
  readSnapshot(): Promise<{ revision: string; rawRows: SettingRow[] }>
  loadRows(): Promise<SettingRow[]>
  listOverrides(): Promise<SettingOverride[]>
}

export interface SettingsSaveCommand {
  adminId: string
  patch: unknown
  now: string
}

/** 保存、审计与版本一起提交；读取服务随后按版本填充缓存，保存不改缓存。 */
export interface SettingsSaveStore {
  save(command: SettingsSaveCommand): Promise<{ changed: boolean; revision: string }>
}
