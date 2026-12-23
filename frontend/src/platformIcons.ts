/// <reference types="vite/client" />

import youtube from '../../browser-extension/extension/icons/youtube.svg?inline'
import x from '../../browser-extension/extension/icons/x.svg?inline'
import instagram from '../../browser-extension/extension/icons/instagram.svg?inline'
import bilibili from '../../browser-extension/extension/icons/bilibili.svg?inline'
import douyin from '../../browser-extension/extension/icons/douyin.svg?inline'
import wechat from '../../browser-extension/extension/icons/wechat-channels.svg?inline'
import xiaohongshu from '../../browser-extension/extension/icons/xiaohongshu.svg?inline'

export const platformIcons: Readonly<Partial<Record<string, string>>> = { youtube, x, instagram, bilibili, douyin, wechat, xiaohongshu }
