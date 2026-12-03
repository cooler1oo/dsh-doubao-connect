/**
 * Pure request body construction for Doubao's `/chat/completion` endpoint.
 * Zero Node I/O (uses Web Standard `crypto.randomUUID()`).
 *
 * @module dsh-doubao-connect/domain/wire/request-body
 */
import {
  CHAT_AGENT_MODE,
  DOUBAO_IMAGE_MODEL_ID,
  TASK_AGENT_MODE,
  TASK_RUNTIME_LOCAL_PC,
  TASK_SANDBOX_AUTH_ALLOW_ALL,
  findDoubaoModel,
  findReasoningLevel,
  inputSkillOf,
  isTaskModel,
  levelIdOf,
  needDeepThinkValue,
  resolveReasoningLevel,
} from '../catalog/index.ts'
import {
  DEFAULT_BOT_ID,
  type ChatRequestOptions,
  type DoubaoAttachment,
  type TaskEnvContext,
} from './types.ts'

function nextUuid(): string {
  return globalThis.crypto.randomUUID()
}

/** Whether a request asks for local-PC task mode. */
export function taskModeEnabled(
  options: ChatRequestOptions,
  taskEnvFlag?: string,
): boolean {
  if (options.taskMode !== undefined) return options.taskMode
  if (isTaskModel(options.modelKey)) return true
  if (taskEnvFlag === undefined) return false
  return /^(1|true|on|yes)$/i.test(taskEnvFlag.trim())
}

/** Add the 「生成图片：」 prefix that Doubao's image skill requires. */
export function withImagePrefix(prompt: string, options: ChatRequestOptions = {}): string {
  const isImageTurn = options.skill === 'imageGen' || options.modelKey === DOUBAO_IMAGE_MODEL_ID
  if (!isImageTurn) return prompt
  if (/^\s*(生成图片|生成一张|画一张|画个|绘制)/.test(prompt)) return prompt
  return `生成图片：${prompt}`
}

/** Build `ext.general_task_param` from host-provided `TaskEnvContext`. */
export function buildGeneralTaskParam(
  localMessageId: string,
  env: TaskEnvContext,
  prompt?: string,
): Record<string, unknown> {
  return {
    thread_local_message_id: [localMessageId],
    client_option: {
      shared_folder_path: [env.workspace, env.agentWorkspace],
      enable_sandbox: true,
      os: env.os,
      client_env_id: env.clientEnvId,
      sandbox_id: `route-${nextUuid()}`,
      workspace: env.workspace,
      agent_workspace: {
        agent_workspace: env.agentWorkspace,
        local_skill_paths: [...env.localSkillPaths],
      },
      sandbox_auth_type: TASK_SANDBOX_AUTH_ALLOW_ALL,
    },
    runtime_type: TASK_RUNTIME_LOCAL_PC,
    need_modify_conversation: false,
    agent_task_param: {
      runtime_type: TASK_RUNTIME_LOCAL_PC,
      device_name: env.deviceName,
      workspace: env.workspace,
      local_device_id: env.localDeviceId,
      local_app_id: env.localAppId,
      sandbox_auth_type: TASK_SANDBOX_AUTH_ALLOW_ALL,
    },
    agent_task_param_change: {
      runtime_changed: false,
      device_changed: false,
      sandbox_auth_type_changed: false,
    },
    ...(prompt !== undefined
      ? { task_input_json: JSON.stringify({ text: prompt, files: [], skills: [] }) }
      : {}),
  }
}

function attachmentBlock(attachments: readonly DoubaoAttachment[]) {
  return {
    block_type: 10052,
    block_id: nextUuid(),
    parent_id: '',
    meta_info: [],
    extra_info: {},
    append_fields: [],
    content: {
      attachment_block: {
        attachments: attachments.map((attachment) => ({
          type: 1,
          identifier: attachment.identifier,
          image: {
            name: attachment.name,
            uri: attachment.uri,
            image_ori: {
              url: '',
              width: attachment.width,
              height: attachment.height,
              format: attachment.format,
              url_formats: {},
            },
          },
          parse_state: 0,
          review_state: 1,
          upload_status: 1,
          progress: 100,
          src: '',
        })),
      },
      pc_event_block: '',
    },
  }
}

const FALLBACK_TASK_ENV: TaskEnvContext = {
  workspace: '.',
  agentWorkspace: '.doubao/agent_mode/workspace',
  os: 'Windows',
  deviceName: 'local',
  clientEnvId: 'env-default',
  localSkillPaths: [],
  localDeviceId: '',
  localAppId: '',
}

export interface BuildChatBodyRuntimeHints {
  taskEnvFlag?: string
  deepThinkEnvFlag?: string
  modeIdEnvFlag?: string
  nowMs?: number
}

/** Build the JSON payload Doubao's `/chat/completion` endpoint expects. */
export function buildChatBody(
  prompt: string,
  options: ChatRequestOptions = {},
  hints: BuildChatBodyRuntimeHints = {},
) {
  prompt = withImagePrefix(prompt, options)
  const attachments = options.attachments ?? []
  const model = findDoubaoModel(options.modelKey)
  const resolvedLevel = resolveReasoningLevel(options.reasoningLevel)
  const level = findReasoningLevel(resolvedLevel?.id ?? options.reasoningLevel)
  const task = taskModeEnabled(options, hints.taskEnvFlag)
  const taskModelSelected = isTaskModel(model.id) || options.taskMode === true
  const deepThink = options.deepThink === true
    || (options.deepThink === undefined && hints.deepThinkEnvFlag === '1')
  const needDeepThink = taskModelSelected && options.deepThink === undefined
    ? 10001
    : needDeepThinkValue(deepThink)
  const agentMode = options.agentMode ?? (task ? TASK_AGENT_MODE : CHAT_AGENT_MODE)
  const localMessageId = nextUuid()
  const modeId = (options.modeId ?? hints.modeIdEnvFlag ?? '').trim() || (task ? '3' : '1')
  const plainTaskParam = { server_do_compare: true }
  const taskParam = task
    ? buildGeneralTaskParam(
        localMessageId,
        options.taskEnv ?? FALLBACK_TASK_ENV,
        taskModelSelected ? prompt : undefined,
      )
    : plainTaskParam
  const modelExtraParams: Record<string, string> = taskModelSelected
    ? {
        input_token_limit: '256k',
        ...(model.id === 'seed-lite-7b' ? { reasoning_effort: levelIdOf(level.level) } : {}),
      }
    : {}
  const nowMs = hints.nowMs ?? Date.now()
  const encodedSkill = inputSkillOf(options.skill)

  return {
    messages: [
      {
        local_message_id: localMessageId,
        message_status: 0,
        content_block: [
          {
            block_type: 10000,
            block_id: nextUuid(),
            parent_id: '',
            meta_info: [],
            append_fields: [],
            content: {
              text_block: { text: prompt, icon_url: '', icon_url_dark: '', summary: '' },
              pc_event_block: '',
            },
          },
          ...(attachments.length === 0 ? [] : [attachmentBlock(attachments)]),
        ],
      },
    ],
    option: {
      send_message_scene: '',
      create_time_ms: nowMs,
      collect_id: '',
      is_audio: false,
      answer_with_suggest: false,
      agent_mode: agentMode,
      tts_switch: false,
      need_deep_think: needDeepThink,
      click_clear_context: false,
      from_suggest: false,
      is_regen: false,
      is_replace: false,
      is_from_click_option: false,
      is_from_click_softlink: false,
      disable_sse_cache: false,
      select_text_action: '',
      is_select_text: false,
      resend_for_regen: false,
      scene_type: 0,
      unique_key: nextUuid(),
      start_seq: 0,
      need_create_conversation: options.continueConversation !== true,
      conversation_init_option: { need_ack_conversation: true },
      ...(taskModelSelected && options.continueConversation !== true
        ? { conversation_mode: 2 }
        : {}),
      conversation_init_ext: {
        model_item_key: model.id,
        reasoning_effort: String(level.level),
        mode_id: modeId,
      },
      regen_query_id: [],
      edit_query_id: [],
      regen_instruction: '',
      no_replace_for_regen: false,
      message_from: 0,
      shared_app_name: '',
      shared_app_id: '',
      sse_recv_event_options: { support_chunk_delta: true },
      support_lazy_fetch_stream: true,
      is_ai_playground: false,
      is_old_user: true,
      general_task_param: taskParam,
      recovery_option: {
        is_recovery: false,
        req_create_time_sec: Math.floor(nowMs / 1000),
        append_sse_event_scene: 0,
      },
      message_storage_type: 0,
      related_deleted_message_ids: {},
      connector_info_list: [],
      model_config: {
        model_item_key: model.id,
        model_extra_params: modelExtraParams,
        reasoning_effort: level.level,
      },
      aggregate_params: {
        mention_skill_list: '[]',
        mention_plugin_list: '[]',
        mention_ext: '[{}]',
        conversation_mode: taskModelSelected && options.continueConversation !== true
          ? '2'
          : deepThink
            ? '1'
            : '',
        mode_id: modeId,
        model_item_key: model.id,
        agent_mode: String(agentMode),
        reasoning_effort: String(level.level),
        provider_id: '',
      },
    },
    client_meta: {
      local_conversation_id: `local_${nextUuid()}`,
      conversation_id: options.conversationId ?? '',
      bot_id: DEFAULT_BOT_ID,
      last_section_id: '',
      last_message_index: null,
      local_permissions: [
        { permission_name: 'ACCESS_COARSE_LOCATION', status: 1 },
        { permission_name: 'ACCESS_FINE_LOCATION', status: 1 },
        { permission_name: 'ACCESS_BACKGROUND_LOCATION', status: 1 },
      ],
    },
    user_context: [],
    ext: {
      agent_mode: String(agentMode),
      use_deep_think: String(needDeepThink),
      sub_conv_firstmet_type: '1',
      general_task_param: JSON.stringify(taskParam),
      collection_id: '',
      is_finish: '1',
      conversation_init_option: JSON.stringify({ need_ack_conversation: true }),
      commerce_credit_config_enable: '0',
      ...(encodedSkill === undefined ? {} : { input_skill: encodedSkill }),
    },
  }
}
