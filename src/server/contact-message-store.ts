/** HTTP业务完成校验后提供可信身份、内容与时间；存储不处理验证码或通知。 */
export interface ContactMessageInsert {
  id: string
  userId: string | null
  email: string
  topic: string
  message: string
  createdAt: string
}
/** 单条留言固定以open状态创建，未知数据库异常保留原对象。 */
export interface ContactMessageStore { insert(command: ContactMessageInsert): Promise<void> }
