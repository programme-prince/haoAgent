// Core daemon module error codes (excluding collab-engine, which lives in collab-errors.ts).
// Every key here must match packages/web-ui/src/locales/{zh-CN,en-US}/errors.json.

export const ZH_CN_CORE_ERRORS = {
  // ai-account-store.ts
  "core.accountDirOutOfBounds": "账号目录超出托管范围: {{path}}",
  "core.managedAccountNotFound": "未找到指定的托管账号",
  "core.openCodeDefaultCredsEmpty": "系统默认 OpenCode 凭证为空，无法导入。",
  "core.thirdPartyApiUnsupported": "{{provider}} 暂不支持第三方 API 接入",
  "core.aiAccountNotFound": "未找到指定的 AI 账户",
  "core.aiAccountsReadOnly": "haoAgent 不再支持应用内切换或管理 AI 账户。请在 cc-switch 或 magpie 中切换，haoAgent 会自动识别。",
  "core.officialAccountNotEditable": "该账户为官方登录账户，不能按第三方 API 配置编辑",
  "core.apiKeyRequired": "请填写 API Key",
  "core.ccSwitchMissing": "未找到 cc-switch 数据库。",
  "core.ccSwitchUnreadable": "无法读取 cc-switch 数据库。请检查访问权限和 cc-switch 版本。",
  "core.ccSwitchProviderMissing": "这个供应商已从 cc-switch 移除。请重新打开列表。",
  "core.ccSwitchOAuth": "官方 OAuth 登录不能导入。请在托管账号中单独登录。",
  "core.ccSwitchUnsupported": "暂时只支持导入 Codex 和 Claude Code 的供应商。",
  "core.ccSwitchIncomplete": "这个供应商没有可导入的 API Key 和兼容的接口配置。",
  "core.ccSwitchImportFailed": "无法保存托管账号。请检查 haoAgent 数据目录的写入权限。",
  "core.aiSystemWriteUnsupported": "仅支持将 Codex 或 Claude Code 的第三方 API 账户写入系统默认。",
  "core.aiSystemWriteBusy": "这个引擎正在执行任务。请在任务结束后写入系统默认。",
  "core.aiSystemWriteExpired": "确认已失效，请重新发起写入。",
  "core.aiSystemConfigInvalid": "系统配置格式无效或路径指向特殊文件，无法安全替换。",
  "core.aiSystemConfigReadFailed": "无法读取系统配置。请检查文件访问权限。",
  "core.aiSystemConfigChanged": "账户或系统配置已变更。请刷新后重新确认写入。",
  "core.aiSystemConfigWriteFailed": "无法备份或替换系统配置。请检查文件和备份目录的写入权限。",
  "core.antigravitySnapshotMissing": "该 Antigravity 账号缺少已保存的凭证快照，请重新登录并保存。",

  // antigravity-credential-bridge.ts
  "core.antigravityCredentialTooLarge": "Antigravity 凭证体积超出 Windows 凭据管理器上限（2560 字节）",
  "core.antigravityCredentialInvalid": "无效的 Antigravity 凭证格式，无法写入",

  // approval-hub.ts
  "core.answerAllQuestions": "请先回答每个问题",
  "core.askExpiredOrResolved": "该待确认请求已过期或已处理，请刷新后再试",
  "core.askInvalidDecision": "无效的处理动作",

  // artifact-delivery.ts
  "core.artifactInvalidFilename": "无效的 Artifact 文件名",
  "core.artifactUniqueNameFailed": "无法为 Artifact 分配唯一文件名",
  "core.artifactWriteFailed": "无法写入 Artifact 文件",
  "core.artifactCopyFailed": "无法复制 Artifact 文件到附件目录",
  "core.artifactTooLarge": "Artifact 文件过大（超过 {{maxMb}} MB 上限）",
  "core.artifactInputRequired": "请提供 path，或同时提供 filename 与 content",
  "core.artifactInvalidPath": "非法的 Artifact 路径",
  "core.artifactOutsideAllowed": "Artifact 文件位于允许目录之外",
  "core.artifactFileNotFound": "找不到指定文件: {{path}}",
  "core.artifactNotAFile": "Artifact 路径必须是文件",
  "core.artifactInvalidRelativePath": "非法的 Artifact 相对路径",

  // automation-engine.ts
  "core.cronInvalidField": "无效的 Cron 字段: {{field}}",
  "core.cronInvalidStep": "无效的 Cron 步长: {{part}}",
  "core.cronInvalidRange": "无效的 Cron 范围: {{part}}",
  "core.cronInvalidFieldCount": "Cron 表达式必须为 5 个字段（分 时 日 月 周），收到: \"{{expr}}\"",
  "core.cronNoMatchInYear": "Cron 表达式在未来 366 天内无匹配触发时间: \"{{expr}}\"",
  "core.onceRunAtRequired": "once 触发类型必须提供 ISO 格式的 runAt 时间",
  "core.invalidRunAt": "无效的 runAt 时间格式: \"{{raw}}\"",
  "core.intervalMinSeconds": "interval 触发类型的 intervalSec 必须 >= 10 秒",
  "core.cronExprRequired": "cron 触发类型必须提供 5 字段 cronExpr",
  "core.unsupportedTriggerType": "不支持的触发类型: {{type}}",
  "core.automationNotFound": "自动化任务不存在: {{id}}",
  "core.automationExecutorMissing": "AutomationEngine 尚未绑定执行器",
  "core.automationAlreadyRunning": "自动化任务 {{id}} 正在执行中",

  // bot-registry.ts
  "core.botIdAlreadyExists": "实际名称（目录 ID）「{{id}}」已存在，请换一个英文名称",

  // checkpoint-disk.ts
  "core.filenameEncodingInvalid": "文件名编码异常",
  "core.headUnavailable": "HEAD 不可用",
  "core.repoScopeInvalid": "仓库范围异常",
  "core.indexInvalid": "索引异常",
  "core.indexEntryInvalid": "索引条目异常",

  // checkpoint-recovery.ts
  "core.recoveryRecordVerifyFailed": "恢复记录校验失败",
  "core.recoveryRecordExpired": "恢复记录已失效",
  "core.backupVersionMismatch": "备份版本不符",
  "core.confirmExpired": "确认已过期，请重新检查",
  "core.anotherRecoveryRunning": "另一次恢复正在执行",
  "core.previewVersionChanged": "预览版本或操作已变化，请重新检查",
  "core.workspaceChangedDuringConfirm": "确认期间目录占用、HEAD、索引或磁盘已变化，请重新检查",
  "core.snapshotVersionChanged": "快照版本已变化",
  "core.checkExpired": "检查已过期",
  "core.sessionOccupancyChanged": "会话或目录占用已变化",
  "core.recoveryBackupSpaceLow": "本机恢复备份空间不足",
  "core.backupVerifyFailed": "备份校验失败",

  // window-occupancy.ts
  "core.windowInventoryUnknown": "无法确认所有桌面窗口状态",
  "core.windowWorkspaceChanged": "窗口工作区已变化",
  "core.windowUnsavedEdits": "窗口有未保存编辑",
  "core.windowActiveTerminal": "窗口有活动终端",
  "core.detachedWindowOccupiesWorkspace": "独立窗口占用工作区",
  "core.otherSessionWindowSharesWorkspace": "其他会话窗口共享工作区",

  // checkpoints.ts
  "core.snapshotVerifyFailed": "快照校验失败，无法预览",
  "core.snapshotNotFound": "快照不存在或已过期",

  // file-tree-actions.ts
  "core.filePathMissing": "缺少文件路径",
  "core.filePathInvalid": "文件路径无效",
  "core.fileManagedByApp": "该文件由 haoAgent 管理，请在应用设置中修改",
  "core.fileOutsideDir": "文件位于当前目录外",
  "core.symlinkNotEditable": "无法直接修改符号链接",
  "core.batchActionUnsupported": "批量操作仅支持删除、移动或创建副本",
  "core.batchSelectionEmpty": "请至少选择一个文件或目录",
  "core.batchActionLimit": "单次批量操作不能超过 {{limit}} 项",
  "core.fileMissingRefresh": "文件或目录不存在，请刷新文件树",
  "core.copyFilesOnly": "只能复制文件",
  "core.duplicateNameFailed": "无法分配副本文件名",
  "core.sameDirRenameRequired": "请选择同一目录下的名称",
  "core.targetNameExists": "目标名称已存在",
  "core.unknownFileAction": "未知的文件操作",
  "core.moveDestDirInvalid": "目标目录不存在或不是文件夹",
  "core.moveIntoSelf": "不能移动到自身或其子目录中",
  "core.moveOverwriteTypeMismatch": "无法用文件覆盖目录或用目录覆盖文件",
  "core.moveNameAllocFailed": "无法分配移动后的文件名",
  "core.moveBaseCheckedOutElsewhere": "本地基础分支正在其他 Worktree 中使用，跳过更新",

  // git-workspace.ts
  "core.gitOutputTooLarge": "Git 输出过大，无法预览",
  "core.gitOrDirNotFound": "找不到目录或 Git，请检查工作目录和 Git 安装",
  "remote.localNotGitRepository": "当前目录不是 Git 仓库",
  "core.selectLocalAbsDir": "请选择本地绝对目录",
  "core.selectValidProjectDir": "请选择有效项目文件夹",
  "core.worktreeMissingOrForeign": "所选 Worktree 已移除或不属于此仓库，请刷新后重试",
  "core.worktreeDeleteMainBlocked": "无法删除主工作树或项目当前目录",
  "core.worktreeLocked": "Worktree 已锁定，请先解除锁定",
  "core.worktreeDetachedHead": "Worktree 处于分离 HEAD 状态，请先在 Git 中保存其提交",
  "core.worktreeHasNested": "该目录下还有其他 Worktree，请先处理它们",
  "core.worktreeStateChanged": "Worktree 目录状态已变化，请刷新后重试",
  "core.worktreePathOccupied": "Worktree 路径已被其他文件或链接占用",
  "core.worktreeHasDirtyFiles": "Worktree 内有未提交改动或本地文件，请先处理后再删除",
  "core.worktreeDifferentRepo": "来源会话与项目目录不属于同一 Git 仓库",
  "core.worktreeTargetHasTracked": "Worktree 目标路径包含 Git 已跟踪的文件",
  "core.worktreeParentNotDir": "Worktree 存放位置必须是实际目录",
  "core.worktreeTargetExists": "Worktree 目标目录已存在：{{target}}",
  "core.worktreeNotIgnored": "Git 忽略规则未排除 Worktree 存放目录，请检查项目的 .gitignore",
  "core.worktreeBranchInvalid": "分支名称无效",
  "core.gitInitialCommitRequired": "请先在此仓库创建首次提交",
  "core.worktreeSubdirUncommitted": "项目子目录尚未提交，无法在 Worktree 中打开",
  "core.worktreeParentInsideRepo": "Worktree 存放位置不能在源仓库内",
  "core.gitPathListInvalid": "文件路径列表无效",
  "core.gitPathMustBeRelative": "文件路径必须为工作区内相对路径",
  "core.gitPathDisallowedSegment": "文件路径包含不允许的片段",
  "core.gitPathOutsideWorkspace": "文件路径超出当前工作区",
  "core.gitRefRequired": "请提供有效的 Git 引用",
  "core.gitRefInvalid": "Git 引用名称无效",
  "core.gitCommitMessageRequired": "请输入提交信息",
  "core.gitBaseRefNotFound": "找不到基础参考：{{ref}}",
  "core.gitNothingToCommit": "当前没有可提交的更改",
  "core.gitFileStatusChanged": "文件状态已变化，请刷新",
  "core.gitPreviewTextOnly": "仅预览 512 KB 以内的普通文本文件",

  // github-pulls.ts
  "core.prLinkChanged": "PR 关联已变化，请刷新",
  "core.prUnlinkFirst": "请先解除此会话已有的 PR 关联",

  // group-context-compactor.ts
  "core.statusCardObjectRequired": "状态卡更新内容必须是 JSON 对象",
  "core.statusCardGoalString": "currentGoal 必须是字符串",
  "core.statusCardMarkdownEmpty": "状态卡 Markdown 内容不能为空",
  "core.statusCardDecisionsArray": "decisions 必须是数组",
  "core.statusCardDecisionsInvalid": "decisions 包含非法条目",
  "core.statusCardMilestonesArray": "milestones 必须是数组",
  "core.statusCardMilestonesInvalid": "milestones 包含非法条目",
  "core.statusCardQuestionsArray": "openQuestions 必须是数组",
  "core.statusCardQuestionsInvalid": "openQuestions 包含非法条目",
  "core.statusCardEmpty": "状态卡更新内容不能为空",
  "core.statusCardContentEmpty": "状态卡内容不能为空",

  // item-store.ts
  "core.itemNotInChannel": "工作项不属于当前会话",
  "core.itemIssueLinkChanged": "工作项的 Issue 关联已变化，请刷新后再试",
  "core.itemVersionConflict": "VERSION_CONFLICT: 工作项已更新，请刷新后再试",
  "core.itemNotFound": "工作项不存在: {{id}}",

  // offer-hub.ts
  "core.offerNotFound": "提议卡片不存在: {{id}}",
  "core.offerAlreadyHandled": "提议卡片 {{id}} 已处理（当前状态: {{status}}）",

  // project-runs.ts
  "core.projectActionNotFound": "项目动作不存在，请刷新项目设置",
  "core.projectOrDirChanged": "项目或工作目录已变化，请重新确认",
  "core.projectInitStateChanged": "初始化状态已变化，请检查当前 Worktree",
  "core.projectActionModified": "项目动作已修改，请刷新后重新确认",
  "core.projectActionRunning": "此会话已有项目动作在运行",
  "core.projectRunExpired": "该次执行已过期",
  "core.projectCancelInitFirst": "请先取消正在运行的初始化",

  // recovery-files.ts
  "core.gitMetadataMissing": "Git 元数据缺失",
  "core.gitIndexChanged": "Git 正在写入或索引已变化",
  "core.recoveryProgressCorrupt": "恢复进度损坏",
  "core.snapshotScopeMismatch": "快照范围或索引不一致",
  "core.recoveryTrackedOnly": "仅支持完整、同一索引下的受跟踪文件",
  "core.recoveryPathUnsafe": "工作区或相对路径不安全",
  "core.recoveryParentChanged": "文件上级目录已变化",
  "core.recoveryFileModified": "文件已被修改或替换",

  // side-chat.ts
  "core.sideChatNotFound": "找不到当前主线的旁聊",
  "core.sideChatDeleted": "旁聊已删除",
  "core.sideChatTextRequired": "请选择有文字内容的消息",
  "core.sideChatUpdated": "旁聊已更新，请重新打开",
  "core.sideChatQuestionTooLong": "问题限 4000 字",
  "core.sideChatBusyOrUpdated": "旁聊正在回答或已更新，请重新打开",
  "core.sideChatQuestionRange": "请填写 1 至 4000 字的问题",
  "core.sideChatTurnChanged": "旁聊轮次已变化",

  // subsession-routing.ts
  "core.routingNoAllowlistedModel": "引擎 \"{{runtime}}\" 没有可用的白名单模型，请推荐一个可用模型或指定主会话模型。",
  "core.routingNoMatchingEffort": "模型 \"{{model}}\" 没有符合思考强度上限 {{effort}} 的档位，请改用其他模型。",

  // terminal-auth-store.ts
  "core.terminalParamsInvalid": "终端类型、主机或路径无效",
  "core.terminalCrossHostDenied": "终端 ID 不可跨主机或远程工作区复用",
  "core.terminalCrossSessionDenied": "终端 ID 已绑定到其他会话，禁止跨会话复用",
  "core.activeTerminalNotFound": "未找到对应的活跃终端",
  "core.exitedTerminalNoAuth": "已退出的终端无法授予 Bot 操作权限",

  // tool-free.ts
  "core.sideChatUnsupportedRuntime": "{{runtime}} 暂不支持无工具旁聊，请切换会话引擎",
} as const;

export const EN_US_CORE_ERRORS: Record<keyof typeof ZH_CN_CORE_ERRORS, string> = {
  // ai-account-store.ts
  "core.accountDirOutOfBounds": "Account directory is outside managed scope: {{path}}",
  "core.managedAccountNotFound": "Managed account not found",
  "core.openCodeDefaultCredsEmpty": "Default OpenCode credentials are empty and cannot be imported.",
  "core.thirdPartyApiUnsupported": "{{provider}} does not currently support third-party API connections",
  "core.aiAccountNotFound": "AI account not found",
  "core.aiAccountsReadOnly": "In-app AI account switching and management are disabled. Switch accounts in cc-switch or magpie; haoAgent will detect changes automatically.",
  "core.officialAccountNotEditable": "This is an official sign-in account and cannot be edited as a third-party API config",
  "core.apiKeyRequired": "Please enter an API key",
  "core.ccSwitchMissing": "The cc-switch database could not be found.",
  "core.ccSwitchUnreadable": "Could not read the cc-switch database. Check its permissions and cc-switch version.",
  "core.ccSwitchProviderMissing": "This provider has been removed from cc-switch. Reopen the list to refresh it.",
  "core.ccSwitchOAuth": "Official OAuth sign-ins cannot be imported. Sign in separately with a managed account.",
  "core.ccSwitchUnsupported": "Only Codex and Claude Code providers can be imported.",
  "core.ccSwitchIncomplete": "This provider needs an API key and a compatible endpoint configuration.",
  "core.ccSwitchImportFailed": "Could not save the managed account. Check write permissions for the haoAgent data directory.",
  "core.aiSystemWriteUnsupported": "Only Codex or Claude Code third-party API accounts can be written to the system default.",
  "core.aiSystemWriteBusy": "This engine is running a task. Wait for it to finish before writing the system default.",
  "core.aiSystemWriteExpired": "This confirmation has expired. Start the write again.",
  "core.aiSystemConfigInvalid": "The system configuration is invalid or its path points to a special file. It cannot be replaced safely.",
  "core.aiSystemConfigReadFailed": "Could not read the system configuration. Check file permissions.",
  "core.aiSystemConfigChanged": "The account or system configuration changed. Refresh and confirm the write again.",
  "core.aiSystemConfigWriteFailed": "Could not back up or replace the system configuration. Check permissions for the file and backup directory.",
  "core.antigravitySnapshotMissing": "This Antigravity account is missing a saved credential snapshot. Sign in and save again.",

  // antigravity-credential-bridge.ts
  "core.antigravityCredentialTooLarge": "Antigravity credential exceeds Windows Credential Manager limit (2,560 bytes)",
  "core.antigravityCredentialInvalid": "Invalid Antigravity credential format; cannot write",

  // approval-hub.ts
  "core.answerAllQuestions": "Please answer every question first",
  "core.askExpiredOrResolved": "This pending request has expired or was already handled. Please refresh.",
  "core.askInvalidDecision": "Invalid action for this pending request",

  // artifact-delivery.ts
  "core.artifactInvalidFilename": "Invalid artifact filename",
  "core.artifactUniqueNameFailed": "Unable to allocate a unique artifact filename",
  "core.artifactWriteFailed": "Unable to write artifact file",
  "core.artifactCopyFailed": "Unable to copy artifact file to attachments directory",
  "core.artifactTooLarge": "Artifact file is too large (exceeds {{maxMb}} MB limit)",
  "core.artifactInputRequired": "Provide path, or both filename and content",
  "core.artifactInvalidPath": "Invalid artifact path",
  "core.artifactOutsideAllowed": "Artifact file is outside allowed directories",
  "core.artifactFileNotFound": "File not found: {{path}}",
  "core.artifactNotAFile": "Artifact path must be a file",
  "core.artifactInvalidRelativePath": "Invalid relative artifact path",

  // automation-engine.ts
  "core.cronInvalidField": "Invalid cron field: {{field}}",
  "core.cronInvalidStep": "Invalid cron step: {{part}}",
  "core.cronInvalidRange": "Invalid cron range: {{part}}",
  "core.cronInvalidFieldCount": "Cron expression must have 5 fields (min hour day month weekday), got: \"{{expr}}\"",
  "core.cronNoMatchInYear": "Cron expression has no matching trigger within the next 366 days: \"{{expr}}\"",
  "core.onceRunAtRequired": "once trigger requires an ISO-formatted runAt timestamp",
  "core.invalidRunAt": "Invalid runAt timestamp format: \"{{raw}}\"",
  "core.intervalMinSeconds": "interval trigger requires intervalSec >= 10 seconds",
  "core.cronExprRequired": "cron trigger requires a 5-field cronExpr",
  "core.unsupportedTriggerType": "Unsupported trigger type: {{type}}",
  "core.automationNotFound": "Automation task not found: {{id}}",
  "core.automationExecutorMissing": "AutomationEngine has no bound executor",
  "core.automationAlreadyRunning": "Automation task {{id}} is already running",

  // bot-registry.ts
  "core.botIdAlreadyExists": "Directory ID \"{{id}}\" already exists. Please choose another ASCII name.",

  // checkpoint-disk.ts
  "core.filenameEncodingInvalid": "Invalid filename encoding",
  "core.headUnavailable": "HEAD is unavailable",
  "core.repoScopeInvalid": "Repository scope is invalid",
  "core.indexInvalid": "Git index is invalid",
  "core.indexEntryInvalid": "Git index entry is invalid",

  // checkpoint-recovery.ts
  "core.recoveryRecordVerifyFailed": "Recovery record verification failed",
  "core.recoveryRecordExpired": "Recovery record is no longer valid",
  "core.backupVersionMismatch": "Backup version mismatch",
  "core.confirmExpired": "Confirmation expired. Please recheck.",
  "core.anotherRecoveryRunning": "Another recovery is already running",
  "core.previewVersionChanged": "Preview version or action changed. Please recheck.",
  "core.workspaceChangedDuringConfirm": "Directory occupancy, HEAD, index, or disk changed during confirmation. Please recheck.",
  "core.snapshotVersionChanged": "Snapshot version changed",
  "core.checkExpired": "Check expired",
  "core.sessionOccupancyChanged": "Session or directory occupancy changed",
  "core.recoveryBackupSpaceLow": "Insufficient local backup space for recovery",
  "core.backupVerifyFailed": "Backup verification failed",

  // window-occupancy.ts
  "core.windowInventoryUnknown": "Cannot verify the state of all desktop windows",
  "core.windowWorkspaceChanged": "The window workspace has changed",
  "core.windowUnsavedEdits": "A window has unsaved edits",
  "core.windowActiveTerminal": "A window has an active terminal",
  "core.detachedWindowOccupiesWorkspace": "A separate window occupies the workspace",
  "core.otherSessionWindowSharesWorkspace": "Another session window shares the workspace",

  // checkpoints.ts
  "core.snapshotVerifyFailed": "Snapshot verification failed; cannot preview",
  "core.snapshotNotFound": "Snapshot not found or expired",

  // file-tree-actions.ts
  "core.filePathMissing": "Missing file path",
  "core.filePathInvalid": "Invalid file path",
  "core.fileManagedByApp": "This file is managed by haoAgent. Edit it in app settings.",
  "core.fileOutsideDir": "File is outside the current directory",
  "core.symlinkNotEditable": "Cannot modify symbolic links directly",
  "core.batchActionUnsupported": "Batch actions only support delete, move, or duplicate",
  "core.batchSelectionEmpty": "Select at least one file or folder",
  "core.batchActionLimit": "Batch action cannot exceed {{limit}} items",
  "core.fileMissingRefresh": "File or folder does not exist. Refresh the file tree.",
  "core.copyFilesOnly": "Only files can be duplicated",
  "core.duplicateNameFailed": "Unable to allocate duplicate filename",
  "core.sameDirRenameRequired": "Choose a name in the same directory",
  "core.targetNameExists": "Target name already exists",
  "core.unknownFileAction": "Unknown file action",
  "core.moveDestDirInvalid": "Target directory does not exist or is not a folder",
  "core.moveIntoSelf": "Cannot move into itself or its own subdirectory",
  "core.moveOverwriteTypeMismatch": "Cannot overwrite a directory with a file or vice versa",
  "core.moveNameAllocFailed": "Unable to allocate a filename for the move",
  "core.moveBaseCheckedOutElsewhere": "Local base branch is checked out in another worktree; skipping update",

  // git-workspace.ts
  "core.gitOutputTooLarge": "Git output is too large to preview",
  "core.gitOrDirNotFound": "Directory or Git not found. Check the working directory and Git installation.",
  "remote.localNotGitRepository": "The current directory is not a Git repository",
  "core.selectLocalAbsDir": "Select a local absolute directory",
  "core.selectValidProjectDir": "Select a valid project folder",
  "core.worktreeMissingOrForeign": "Selected worktree was removed or does not belong to this repository. Refresh and try again.",
  "core.worktreeDeleteMainBlocked": "Cannot delete the main worktree or current project directory",
  "core.worktreeLocked": "Worktree is locked. Unlock it first.",
  "core.worktreeDetachedHead": "Worktree is in detached HEAD state. Save its commit in Git first.",
  "core.worktreeHasNested": "Other worktrees exist under this directory. Handle them first.",
  "core.worktreeStateChanged": "Worktree directory state changed. Refresh and try again.",
  "core.worktreePathOccupied": "Worktree path is already occupied by another file or link",
  "core.worktreeHasDirtyFiles": "Worktree has uncommitted changes or local files. Resolve them before deleting.",
  "core.worktreeDifferentRepo": "Source session and project directory do not belong to the same Git repository",
  "core.worktreeTargetHasTracked": "Worktree target path contains Git-tracked files",
  "core.worktreeParentNotDir": "Worktree parent location must be an actual directory",
  "core.worktreeTargetExists": "Worktree target directory already exists: {{target}}",
  "core.worktreeNotIgnored": "Git ignore rules do not exclude the worktree directory. Check the project's .gitignore.",
  "core.worktreeBranchInvalid": "Invalid branch name",
  "core.gitInitialCommitRequired": "Create an initial commit in this repository first",
  "core.worktreeSubdirUncommitted": "Project subdirectory is not yet committed and cannot be opened in a worktree",
  "core.worktreeParentInsideRepo": "Worktree parent location cannot be inside the source repository",
  "core.gitPathListInvalid": "Invalid file path list",
  "core.gitPathMustBeRelative": "File path must be relative to the workspace",
  "core.gitPathDisallowedSegment": "File path contains disallowed segments",
  "core.gitPathOutsideWorkspace": "File path is outside the current workspace",
  "core.gitRefRequired": "Please provide a valid Git reference",
  "core.gitRefInvalid": "Invalid Git reference name",
  "core.gitCommitMessageRequired": "Please enter a commit message",
  "core.gitBaseRefNotFound": "Base reference not found: {{ref}}",
  "core.gitNothingToCommit": "There are no changes to commit",
  "core.gitFileStatusChanged": "File status changed. Please refresh.",
  "core.gitPreviewTextOnly": "Only regular text files up to 512 KB can be previewed",

  // github-pulls.ts
  "core.prLinkChanged": "PR link changed. Please refresh.",
  "core.prUnlinkFirst": "Unlink the existing PR from this session first",

  // group-context-compactor.ts
  "core.statusCardObjectRequired": "Status card update must be a JSON object",
  "core.statusCardGoalString": "currentGoal must be a string",
  "core.statusCardMarkdownEmpty": "Status card Markdown content cannot be empty",
  "core.statusCardDecisionsArray": "decisions must be an array",
  "core.statusCardDecisionsInvalid": "decisions contains an invalid entry",
  "core.statusCardMilestonesArray": "milestones must be an array",
  "core.statusCardMilestonesInvalid": "milestones contains an invalid entry",
  "core.statusCardQuestionsArray": "openQuestions must be an array",
  "core.statusCardQuestionsInvalid": "openQuestions contains an invalid entry",
  "core.statusCardEmpty": "Status card update cannot be empty",
  "core.statusCardContentEmpty": "Status card content cannot be empty",

  // item-store.ts
  "core.itemNotInChannel": "Work item does not belong to the current session",
  "core.itemIssueLinkChanged": "Work item issue link changed. Please refresh and try again.",
  "core.itemVersionConflict": "VERSION_CONFLICT: Work item was updated. Please refresh and try again.",
  "core.itemNotFound": "Work item not found: {{id}}",

  // offer-hub.ts
  "core.offerNotFound": "Proposal card not found: {{id}}",
  "core.offerAlreadyHandled": "Proposal card {{id}} has already been handled (status: {{status}})",

  // project-runs.ts
  "core.projectActionNotFound": "Project action not found. Refresh project settings.",
  "core.projectOrDirChanged": "Project or working directory changed. Please reconfirm.",
  "core.projectInitStateChanged": "Initialization state changed. Check the current worktree.",
  "core.projectActionModified": "Project action was modified. Refresh and reconfirm.",
  "core.projectActionRunning": "A project action is already running in this session",
  "core.projectRunExpired": "This run has expired",
  "core.projectCancelInitFirst": "Cancel the running initialization first",

  // recovery-files.ts
  "core.gitMetadataMissing": "Git metadata is missing",
  "core.gitIndexChanged": "Git is writing or the index has changed",
  "core.recoveryProgressCorrupt": "Recovery progress is corrupted",
  "core.snapshotScopeMismatch": "Snapshot scope or index mismatch",
  "core.recoveryTrackedOnly": "Only complete tracked files under the same index are supported",
  "core.recoveryPathUnsafe": "Workspace or relative path is unsafe",
  "core.recoveryParentChanged": "Parent directory of the file has changed",
  "core.recoveryFileModified": "File has been modified or replaced",

  // side-chat.ts
  "core.sideChatNotFound": "Side chat for this thread not found",
  "core.sideChatDeleted": "Side chat was deleted",
  "core.sideChatTextRequired": "Select a message with text content",
  "core.sideChatUpdated": "Side chat was updated. Please reopen.",
  "core.sideChatQuestionTooLong": "Question must be 4,000 characters or fewer",
  "core.sideChatBusyOrUpdated": "Side chat is answering or was updated. Please reopen.",
  "core.sideChatQuestionRange": "Enter a question between 1 and 4,000 characters",
  "core.sideChatTurnChanged": "Side chat turn changed",

  // subsession-routing.ts
  "core.routingNoAllowlistedModel": "Engine \"{{runtime}}\" has no allowlisted models available. Recommend an available model or specify the primary session model.",
  "core.routingNoMatchingEffort": "Model \"{{model}}\" has no tier within reasoning effort limit {{effort}}. Choose another model.",

  // terminal-auth-store.ts
  "core.terminalParamsInvalid": "Invalid terminal type, host, or path",
  "core.terminalCrossHostDenied": "Terminal ID cannot be reused across hosts or remote workspaces",
  "core.terminalCrossSessionDenied": "Terminal ID is already bound to another session and cannot be reused",
  "core.activeTerminalNotFound": "Active terminal not found",
  "core.exitedTerminalNoAuth": "Cannot grant Bot permissions to an exited terminal",

  // tool-free.ts
  "core.sideChatUnsupportedRuntime": "{{runtime}} does not support tool-free side chat yet. Switch session engine.",
};
