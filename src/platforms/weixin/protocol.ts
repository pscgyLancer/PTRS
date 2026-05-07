// 微信 ilink bot 协议常量与类型定义
// 对应 cc-connect/platform/weixin/types.go

export const MessageType = {
  USER: 1,
  BOT: 2,
} as const

export const MessageItemType = {
  TEXT: 1,
  IMAGE: 2,
  VOICE: 3,
  FILE: 4,
  VIDEO: 5,
} as const

export const MessageState = {
  FINISH: 2,
} as const

export const SessionExpiredErrcode = -14

export const UploadMediaType = {
  IMAGE: 1,
  VIDEO: 2,
  FILE: 3,
} as const

export const TypingStatus = {
  START: 1,
  STOP: 2,
} as const

export interface BaseInfo {
  channel_version?: string
}

export interface CdnMedia {
  encrypt_query_param?: string
  aes_key?: string
  encrypt_type?: number
}

export interface TextItem {
  text?: string
}

export interface ImageItem {
  media?: CdnMedia
  thumb_media?: CdnMedia
  /** 入站图片：原始 AES key 的 hex 字符串（16 字节） */
  aeskey?: string
  mid_size?: number
}

export interface FileItem {
  media?: CdnMedia
  file_name?: string
  len?: string
}

export interface VideoItem {
  media?: CdnMedia
  thumb_media?: CdnMedia
  video_size?: number
}

export interface VoiceItem {
  media?: CdnMedia
  text?: string
  encode_type?: number
}

export interface RefMessage {
  message_item?: MessageItem
  title?: string
}

export interface MessageItem {
  type?: number
  text_item?: TextItem
  voice_item?: VoiceItem
  image_item?: ImageItem
  file_item?: FileItem
  video_item?: VideoItem
  ref_msg?: RefMessage
}

export interface WeixinMessage {
  seq?: number
  message_id?: number
  from_user_id?: string
  to_user_id?: string
  client_id?: string
  create_time_ms?: number
  session_id?: string
  message_type?: number
  message_state?: number
  item_list?: MessageItem[]
  context_token?: string
}

export interface WeixinOutboundMsg {
  from_user_id: string
  to_user_id: string
  client_id: string
  message_type: number
  message_state: number
  item_list?: MessageItem[]
  context_token?: string
}

export interface GetUpdatesReq {
  get_updates_buf: string
  base_info: BaseInfo
}

export interface GetUpdatesResp {
  ret?: number
  errcode?: number
  errmsg?: string
  msgs?: WeixinMessage[]
  get_updates_buf?: string
  longpolling_timeout_ms?: number
}

export interface SendMessageReq {
  msg: WeixinOutboundMsg
  base_info: BaseInfo
}

export interface SendMessageResp {
  ret?: number
  errcode?: number
  errmsg?: string
}

export interface GetUploadURLReq {
  filekey?: string
  media_type?: number
  to_user_id?: string
  rawsize?: number
  rawfilemd5?: string
  filesize?: number
  no_need_thumb?: boolean
  aeskey?: string
  base_info: BaseInfo
}

export interface GetUploadURLResp {
  upload_param?: string
  thumb_upload_param?: string
  upload_full_url?: string
}

export interface SendTypingReq {
  ilink_user_id: string
  typing_ticket: string
  status: number
  base_info: BaseInfo
}

export interface GetConfigReq {
  ilink_user_id: string
  context_token?: string
  base_info: BaseInfo
}

export interface GetConfigResp {
  ret?: number
  errcode?: number
  errmsg?: string
  typing_ticket?: string
}
