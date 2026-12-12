// Template globals: @tskit/ui's HTML helpers (each returns markup: output them with {{{ }}}).
import edge from 'edge.js'
import { elementHtml, moderationNoticeHtml, reportButtonHtml, suspendedBannerHtml, uiScript, uploadStatusHtml } from '@tskit/ui'
import type { DateTime } from 'luxon'

edge.global('ui', { elementHtml, moderationNoticeHtml, reportButtonHtml, suspendedBannerHtml, uiScript, uploadStatusHtml })
edge.global('when', (d: DateTime) => d.toJSDate().toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }))
