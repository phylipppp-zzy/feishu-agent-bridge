import type { UnifiedService } from './adapter.js';
import type { AgyQuotaSnapshot } from './agy-quota.js';
import { formatInlineCode, formatResumeCommand, shortenHomePath } from './card-formatters.js';
import type { Session } from './contracts.js';
import { formatContextUsageBadge, type ContextUsageInfo } from './context-usage.js';
import { providerDisplayLabel, type ChannelCard } from './feishu-cards.js';
import { formatQuotaSummary } from './health-card.js';
import { projectSessionPresentation, type SessionPresentationOptions } from './topic-title-sync.js';
import { formatCompactModelBadge } from './turn-progress-card.js';

type Panel = Pick<ChannelCard, 'text' | 'actions'>;
type NoticeSettings = {paused:boolean; completed:boolean; waiting:boolean; failed:boolean; revision:number};
const lockedSessionGuidance = '请先点击「释放控制」，待卡片刷新后再点击「切换到飞书」恢复续聊。';
const contactControllerGuidance = '请联系当前话题控制者释放控制后重新接入。';

export function lockedSessionReason(session: Session): string | null {
  if (session.native.provider !== 'agy' || session.status !== 'failed' ||
      session.control.input !== 'available' || session.capabilities?.send?.status !== 'temporarily_unavailable') return null;
  const reason = session.capabilities.send.reason ?? session.control.reason;
  return reason?.startsWith('会话因上游响应超时处于锁定态')
    ? '会话因上游响应超时已锁定，当前暂停发送以避免状态冲突。'
    : '会话因上轮结果未确认已锁定，当前暂停发送以避免状态冲突。';
}

function controlButton(session: Session): ChannelCard['actions'][number] {
  const {owner, serviceId, generation} = session.control;
  const ownsControl = !!owner && (owner === 'feishu' || owner === serviceId);
  return {label:ownsControl ? '释放控制' : '切换到飞书',
    value:{action:'control',owner:ownsControl ? owner : serviceId || 'feishu',strategy:'wait',
      ...(ownsControl ? {release:true} : {}),revision:session.revision,controlGeneration:generation}};
}

export function buildLockedSessionRecoveryCard(session: Session, canRelease: boolean): ChannelCard | null {
  const reason = lockedSessionReason(session);
  if (!reason) return null;
  const button = canRelease && session.capabilities?.handoff?.status === 'available' ? controlButton(session) : null;
  const actions = button?.value.release === true ? [button] : [];
  return {title:'会话已锁定，暂无法发送',template:'orange',
    text:`${reason}\n${actions.length ? lockedSessionGuidance : contactControllerGuidance}`,actions};
}

export function noticePanel(session: Session, settings: NoticeSettings, legacy?: {enabled:number; event_types:string}): Panel {
  const base = {action:'notice_settings', revision:session.revision, controlGeneration:session.control.generation, settingsRevision:settings.revision};
  const legacyFilter = !!legacy && JSON.parse(legacy.event_types).length > 0;
  const text = [
    `通知：${settings.paused ? '已暂停' : '开启'}`,
    ...(legacy?.enabled === 0 ? ['旧版暂停同时停止回复同步，恢复通知后继续。'] : []),
    ...(legacyFilter ? ['已有旧版筛选仍同时生效。'] : []),
  ].join('\n');
  return {text, actions:[
    {label:settings.paused ? '恢复通知' : '暂停通知', value:{...base,field:'paused',value:!settings.paused}},
    ...(legacyFilter ? [{label:'清除旧版筛选',value:{...base,field:'legacy',value:false}}] : []),
  ]};
}

function formatBeijingShort(iso?: string | null): string | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return null;
  const bj = new Date(ts + 8 * 3600 * 1000);
  return Number.isFinite(bj.getTime()) ? bj.toISOString().slice(5, 16).replace('T', ' ') : null;
}

export function buildSessionPanel(
  session: Session,
  notice: Panel,
  work: Awaited<ReturnType<UnifiedService['getWorkState']>> | null,
  options?: SessionPresentationOptions & {
    quota?: AgyQuotaSnapshot | null;
    contextUsage?: ContextUsageInfo | null;
    modelBadge?: string;
    canReleaseLockedControl?: boolean;
    lockedReleaseGeneration?: number | null;
  },
): ChannelCard {
  const command = formatResumeCommand(session.native);
  const providerLabel = providerDisplayLabel(session.native.provider);
  const shortPath = shortenHomePath(session.project);
  const shortId = session.native?.nativeSessionId?.trim().slice(0, 8) ?? '';
  const updated = formatBeijingShort(session.updatedAt);
  const modelLabel = options?.modelBadge?.trim() || formatCompactModelBadge(options?.contextUsage?.model);
  const ctxBadge = formatContextUsageBadge(options?.contextUsage);
  const presentation = projectSessionPresentation(session, { accessMode: work ? 'interactive' : 'read_only', ...options });
  const cliHolder = options?.externalHolder ?? null;
  const controlOwnerText = cliHolder
    ? `${presentation.controllerSummary}（${cliHolder.tty?.trim() || `PID ${cliHolder.pid}`}）`
    : presentation.controllerSummary;
  const contextLines = [
    `🤖 Agent：${providerLabel}`,
    `📂 路径：\`${formatInlineCode(shortPath)}\``,
    ...(shortId ? [`🔑 会话：\`${formatInlineCode(shortId)}\``] : []),
    `🎛️ 控制方：${controlOwnerText}`,
    ...(updated ? [`🕒 最近活动：${updated}`] : []),
    ...(modelLabel ? [`🧠 模型：\`${formatInlineCode(modelLabel)}\``] : []),
    ...(ctxBadge ? [`📏 上下文：${ctxBadge.text}`] : []),
  ];
  const quotaLines = session.native.provider === 'agy' && options && 'quota' in options
    ? formatQuotaSummary(options.quota)
    : [];
  const lockedReason = lockedSessionReason(session);
  const handoff = work && !options?.recoveryQuarantined && session.capabilities?.handoff?.status === 'available' ? controlButton(session) : null;
  const control = lockedReason && handoff?.value.release === true && options?.canReleaseLockedControl === false
    ? null : handoff;
  const recoveringReleasedControl = control !== null && session.status === 'read_only' &&
    session.control.owner === null && session.control.input === 'unavailable' &&
    options?.lockedReleaseGeneration === session.control.generation - 1;
  const details = [...(lockedReason ? [lockedReason,
    control?.value.release === true ? lockedSessionGuidance : contactControllerGuidance] : []),
    ...(command ? [`电脑端接回：\`${command}\``] : []), ...quotaLines, notice.text];
  if (!work || (session.status === 'read_only' && !lockedReason)) {
    const roStatus = !work && session.status !== 'read_only' && !presentation.isReconnectWarning && !presentation.isDormant
      ? '只读' : presentation.statusLabel;
    return {
      title: presentation.isCliHeld ? '会话状态（CLI 控制）' : work ? '会话控制' : '只读会话',
      template: roStatus === '只读' ? 'grey' : presentation.template ?? 'grey',
      text: [...contextLines, `状态：${roStatus}`, ...details].join('\n'),
      actions: [
        ...(!lockedReason && !recoveringReleasedControl ? [{ label: '一键接入并续聊', value: { action: 'upgrade' } }] : []),
        ...notice.actions,
        ...(control && (lockedReason || recoveringReleasedControl || control.value.release === true) ? [control] : []),
      ],
    };
  }

  const base = {revision:session.revision,controlGeneration:session.control.generation};
  const available = session.control.input === 'available' && !options?.recoveryQuarantined;
  const running = work.runningTurns;
  const queued = work.queuedInputs;
  const actions: ChannelCard['actions'] = [];
  if (available && session.capabilities?.interrupt?.status === 'available') {
    running.forEach((turn,index) => actions.push({
      label:running.length === 1 ? '中断当前回复' : `中断本轮回复 ${index+1}`,
      type:'primary',
      value:{action:'stop',turnId:turn.turnId,...base,...(running.length === 1 ? {fallbackCurrent:true} : {})},
    }));
  }
  if (available && session.capabilities?.queue?.status === 'available') {
    queued.forEach((item,index) => actions.push({label:queued.length === 1 ? '撤回排队' : `撤回排队 ${index+1}`,value:{action:'cancel',inputId:item.inputId,...base}}));
  }
  if (available && !lockedReason) {
    actions.push({
      label: running.length ? '排队压缩上下文 (/compact)' : '压缩上下文 (/compact)',
      value: { action: 'compact', ...base },
    });
  }
  actions.push(...notice.actions);
  if (!available) actions.push({label:'重新接入',value:{action:'upgrade'}});
  const archived = session.archived === true || String(session.status) === 'archived';
  if (work.canArchive) actions.push({
    label:archived ? '恢复归档' : '归档',value:{action:'archive',archived:!archived,...base},
  });
  if (control) actions.push(control);
  const status = archived ? '已归档' : presentation.statusLabel;
  const text = [...contextLines, `状态：${status}`, ...details, ...(queued.length ? [`排队中：${queued.length} 条`] : [])].join('\n');
  const template = archived ? 'grey' : presentation.template;
  return {title:'会话控制',text,actions,...(template ? {template} : {})};
}
