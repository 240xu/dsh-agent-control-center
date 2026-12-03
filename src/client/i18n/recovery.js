/*
 * Recovery page vocabulary (module I).
 *
 * The page is one switch and one line of last-pass counts, so the dictionary is
 * deliberately small: everything the engine does with the policy numbers lives
 * in the module and its tests, not in user-visible copy.
 */
ACC.addI18n({
  zh: {
    'nav.recovery': '中断续跑',
    'recovery.pageTitle': '重启后自动续跑',
    'recovery.describe': '会话被中断时，宿主启动后按官方 retry 的方式把上一轮接上；有次数与冷却限制，不会自动批准审批',
    'recovery.notifyOnly': '当前为「只记录」：只标记可恢复的会话，不写入任何会话',
    'recovery.deploymentOff': '部署配置已禁用（config.autoContinue=false），开关暂不可用',
    'recovery.apiMissing': '宿主未提供续跑接口，开关暂不可用',
    'recovery.lastPass': '上次 {at} · 继续 {continued} · 跳过 {skipped}',
    'recovery.switchLabel': '自动续跑',
    'recovery.switchOn': '已开启',
    'recovery.switchOff': '已关闭',
    'recovery.switchBusy': '切换中…',
    'recovery.failed': '读取续跑状态失败',
    'recovery.setFailed': '切换失败',
    'recovery.resumeUnavailable': '宿主未提供续跑接口',
  },
  en: {
    'nav.recovery': 'Auto-continue',
    'recovery.pageTitle': 'Continue after a restart',
    'recovery.describe': 'When a turn is interrupted, the host resumes it after restart the way an official retry does; attempts and cooldown are bounded, and no approval is granted automatically',
    'recovery.notifyOnly': 'Notice only: resumable sessions are marked but nothing is written',
    'recovery.deploymentOff': 'The deployment disabled automatic continuation (config.autoContinue=false), so the switch is unavailable',
    'recovery.apiMissing': 'The host exposes no continuation API, so the switch is unavailable',
    'recovery.lastPass': 'Last pass {at} · {continued} continued · {skipped} skipped',
    'recovery.switchLabel': 'Automatic continuation',
    'recovery.switchOn': 'On',
    'recovery.switchOff': 'Off',
    'recovery.switchBusy': 'Switching…',
    'recovery.failed': 'Could not read the continuation state',
    'recovery.setFailed': 'Could not switch it',
    'recovery.resumeUnavailable': 'The host exposes no continuation API',
  },
})
