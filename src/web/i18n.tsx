import React, { createContext, useCallback, useContext, useLayoutEffect, useMemo, useState } from 'react'
import { en, type Translations } from './locales/en'
import { zhCN } from './locales/zh-CN'
import type { TimelineEvent } from '../core/types'

export type Locale = 'en' | 'zh-CN'

const STORAGE_KEY = 'pi_session_viewer_locale'

const translations: Record<Locale, Translations> = {
  en,
  'zh-CN': zhCN,
}

const zhTitleTranslations = new Map<string, string>([
  ['User', '用户'],
  ['Pi Response', 'Pi 回复'],
  ['System Prompt', '系统提示词'],
  ['Pi Native Prompt', 'Pi 原生提示词'],
  ['Tool Definitions', '工具定义'],
  ['Pi Native Tool Definitions', 'Pi 原生工具定义'],
  ['Model Switch', '模型切换'],
  ['Thinking Level Switch', 'Thinking 等级切换'],
  ['Context Compaction', '上下文压缩'],
  ['Context Edit', '上下文编辑'],
  ['Usage', '用量'],
  ['Branch Summary', '分支摘要'],
  ['Branch label', '分支标签'],
  ['Session info', '会话信息'],
  ['Session setup', '会话设置'],
  ['Current branch', '当前分支'],
  ['Base Template', '基础模板'],
])

interface I18nContextValue {
  locale: Locale
  setLocale: (locale: Locale) => void
  t: Translations
  localizeTitle: (title: string) => string
  localizeSummary: (event: TimelineEvent) => string
}

const I18nContext = createContext<I18nContextValue | null>(null)

function detectInitialLocale(): Locale {
  try {
    const saved = localStorage.getItem(STORAGE_KEY)
    if (saved === 'en' || saved === 'zh-CN') return saved
    if (typeof navigator !== 'undefined' && navigator.language && navigator.language.toLowerCase().startsWith('zh')) {
      return 'zh-CN'
    }
  } catch {
    // ignore localStorage/navigator error in non-browser environments
  }
  return 'en'
}

export function localizeEventTitle(title: string, locale: Locale): string {
  if (locale === 'en') return title

  const direct = zhTitleTranslations.get(title)
  if (direct) return direct

  // Pattern matches
  const callMatch = title.match(/^Call (.+)$/)
  if (callMatch) return `调用 ${callMatch[1]}`

  const failedMatch = title.match(/^(.+) failed$/)
  if (failedMatch) return `${failedMatch[1]} 返回失败`

  const resultMatch = title.match(/^(.+) result$/)
  if (resultMatch) return `${resultMatch[1]} 返回结果`

  const messageMatch = title.match(/^Message: (.+)$/)
  if (messageMatch) return `消息：${messageMatch[1]}`

  const customMatch = title.match(/^Custom event: (.+)$/)
  if (customMatch) return `自定义事件：${customMatch[1]}`

  const customMsgMatch = title.match(/^Custom message: (.+)$/)
  if (customMsgMatch) return `自定义消息：${customMsgMatch[1]}`

  const histBranchMatch = title.match(/^Historical branch (\d+)$/)
  if (histBranchMatch) return `历史分支 ${histBranchMatch[1]}`

  const turnMatch = title.match(/^Turn (\d+)$/)
  if (turnMatch) return `第 ${turnMatch[1]} 轮`

  const usageMatch = title.match(/^Usage: (.+)$/)
  if (usageMatch) return `用量：${usageMatch[1]}`

  const unknownMatch = title.match(/^Unknown event: (.+)$/)
  if (unknownMatch) return `未知事件：${unknownMatch[1]}`

  return title
}

/** Translate only viewer-generated metadata, never the recorded transcript. */
function localizeEventSummary(event: Pick<TimelineEvent, 'kind' | 'title' | 'summary'>, locale: Locale): string {
  const summary = event.summary
  if (locale !== 'zh-CN') return summary
  if (event.kind === 'tool-definitions') {
    const mounted = summary.match(/^Mounted (\d+) API tools$/)
    return mounted ? `挂载 ${mounted[1]} 个 API 工具` : summary === 'No active API tools' ? '没有启用的 API 工具' : summary
  }
  if (event.kind === 'system-prompt' && summary === 'Empty system prompt') return '明确记录的空提示词'
  if (event.kind === 'assistant' && summary === 'No text content') return '没有文本内容'
  return summary
}

export function I18nProvider({ children }: { children: React.ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(() => detectInitialLocale())

  const setLocale = useCallback((nextLocale: Locale) => {
    setLocaleState(nextLocale)
    try {
      localStorage.setItem(STORAGE_KEY, nextLocale)
    } catch {
      // ignore
    }
  }, [])

  useLayoutEffect(() => {
    document.documentElement.lang = locale
  }, [locale])

  const t = useMemo(() => translations[locale], [locale])
  const localizeTitle = useCallback((title: string) => localizeEventTitle(title, locale), [locale])
  const localizeSummary = useCallback((event: TimelineEvent) => localizeEventSummary(event, locale), [locale])

  const value = useMemo(
    () => ({ locale, setLocale, t, localizeTitle, localizeSummary }),
    [locale, setLocale, t, localizeTitle, localizeSummary],
  )

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useI18n(): I18nContextValue {
  const context = useContext(I18nContext)
  if (!context) {
    throw new Error('useI18n must be used within an I18nProvider')
  }
  return context
}
