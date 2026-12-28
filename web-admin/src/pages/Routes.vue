<template>
  <el-card shadow="never">
    <template #header>
      <div class="head"><b>触发路由</b> <HelpTip title="触发路由是什么">
          <p>业务场景 → 发给哪个 AI / 会话连续性 / 怎么送达；保存后点该行「调用代码」给业务系统。</p>
          <p>完整生命周期、字段对照与对接三步，见官网「<b>开发文档</b>」。</p>
        </HelpTip>
        <el-button style="margin-left: auto" @click="openDocs('routes')">开发文档</el-button>
        <el-button v-if="s.can('routes:write')" type="primary" @click="openCreate">新建路由</el-button></div>
    </template>
    <el-alert v-if="returnToClient" title="接入方草稿已临时保留，创建路由后可返回继续授权。刷新浏览器会丢失这份草稿。" type="info" :closable="false" show-icon style="margin-bottom:12px"><el-button link type="primary" @click="returnToClientDraft">返回接入方草稿</el-button></el-alert>
    <el-alert v-if="listError" :title="listError" type="error" :closable="false" show-icon><el-button link @click="load">重试读取</el-button></el-alert>
    <ListLocationBar v-model="listQuery" :count="locatedRows.length" :total="list.length" :focus="listFocus" :related-focus="relatedFocus" :return-to="listReturnTo" @clear="clearListLocation" />
    <el-empty v-if="!listLoading && !listError && !list.length" description="暂无触发路由">
      <el-button v-if="s.can('routes:write')" type="primary" @click="openCreate">建第一条</el-button>
    </el-empty>
    <el-table v-else v-loading="listLoading" :data="locatedRows" :empty-text="listQuery || listFocus ? '没有匹配的对象，请调整或清除筛选' : '暂无数据'">
      <el-table-column label="场景" min-width="220" show-overflow-tooltip>
        <template #default="{ row }">
          <div class="route-main">
            <code>{{ row.route_key }}</code>
            <b>{{ row.name || row.route_key }}</b>
            <span v-if="row.description" class="muted ellipsis">{{ row.description }}</span>
          </div>
        </template>
      </el-table-column>
      <el-table-column label="调度链路" min-width="210">
        <template #default="{ row }">
          <div class="route-stack">
            <div>
              <el-tag effect="plain" type="info">{{ row.target }}</el-tag>
              <span v-if="row.project" class="muted mono"> / {{ row.project }}</span>
            </div>
            <span class="muted">{{ sessionLabel(row) }}</span>
          </div>
        </template>
      </el-table-column>
      <el-table-column label="能力与治理" min-width="280">
        <template #default="{ row }">
          <div class="feature-tags">
            <el-tag v-for="tag in featureTags(row)" :key="tag.label" size="small" effect="plain" :type="tag.type">{{ tag.label }}</el-tag>
          </div>
        </template>
      </el-table-column>
      <el-table-column label="运行状态" width="190">
        <template #default="{ row }">
          <div class="status-stack">
            <div>
              <el-tag size="small" effect="plain" :type="row.enabled ? 'success' : 'info'">{{ row.enabled ? '已启用' : '已停用' }}</el-tag>
              <el-tag size="small" effect="plain" :type="permTag(row.permission).type">{{ permTag(row.permission).label }}</el-tag>
            </div>
            <el-tooltip :content="coverage(row).hint" placement="top">
              <span class="coverage" :class="coverage(row).tagType">{{ coverage(row).text }}</span>
            </el-tooltip>
          </div>
        </template>
      </el-table-column>
      <el-table-column label="操作" column-key="actions" width="512" fixed="right" align="right">
        <template #default="{ row }">
          <div class="route-actions">
          <el-button link type="primary" @click="router.push({ path: '/agent-clients', query: { workspace: row.route_key } })">本地智能体配置</el-button>
          <el-button v-if="canPreview(row)" link type="primary" :disabled="Boolean(listError)" @click="previewKey = row.route_key">路由试查</el-button>
          <el-button link type="primary" @click="openCode(row)">调用代码</el-button>
          <el-button v-if="s.can('routes:write')" link type="primary" :disabled="Boolean(listError)" @click="openEdit(row)">编辑</el-button>
          <el-popconfirm v-if="s.can('routes:write')" title="删除该路由？业务侧再调用会报未知 route。" width="240" @confirm="del(row.route_key)">
            <template #reference><el-button link type="danger">删</el-button></template>
          </el-popconfirm>
          </div>
        </template>
      </el-table-column>
    </el-table>
  </el-card>

  <KnowledgeRouteComparison v-if="previewKey" :initial-route-key="previewKey" :bases="kbOptions" @close="previewKey = ''" />

  <!-- 新建/编辑路由 -->
  <el-drawer v-model="open" :title="editing ? '编辑路由' : '新建路由'" size="640px" :before-close="formGuard.beforeClose">
    <el-alert v-if="dependencyErrors.length" :title="`关联配置读取失败：${dependencyErrors.join('、')}。已有输入保持不变，不能据此判断这些配置不存在。`" type="warning" :closable="false" show-icon style="margin-bottom:12px"><el-button link :loading="dependenciesLoading" @click="loadDependencies">重试读取关联配置</el-button></el-alert>
    <el-form label-position="top" :disabled="saving || !s.can('routes:write')">
      <el-tabs v-model="routeFormTab" class="console-tabs route-form-tabs">
        <el-tab-pane label="基础与大脑" name="basic">
      <el-form-item>
        <template #label>{{ routeFieldTitle('route_key', '场景标识') }} <span v-if="routeFieldRequired('route_key')" class="field-required">*</span> <HelpTip :title="routeFieldTitle('route_key', '场景标识')">
          <p>配置本地智能体时，可使用“本地智能体 → 接入配置”，集中设置授权入口、系统说明、工具与审批。本页保留业务路由及高级治理设置。</p>
          <p>{{ routeFieldDesc('route_key', '本场景的唯一标识，触发方凭它调用。') }}</p>
          <p><b>建好后不可改</b>（触发方代码里写死了它）；小写字母 / 数字 / 中划线。场景配置随时改，key 不变触发方就无感知。</p>
        </HelpTip></template>
        <el-input v-model="form.route_key" :disabled="editing || saving" placeholder="如 business-assistant" class="mono" />
      </el-form-item>
      <el-form-item>
        <template #label>{{ routeFieldTitle('name', '名称') }} <span v-if="routeFieldRequired('name')" class="field-required">*</span> <HelpTip :title="routeFieldTitle('name', '名称')">
          <p>{{ routeFieldDesc('name', '后台展示的人类可读名称。') }}</p>
        </HelpTip></template>
        <el-input v-model="form.name" placeholder="如 业务助手" />
      </el-form-item>
      <el-form-item>
        <template #label>{{ routeFieldTitle('target', '调度目标') }} <span v-if="routeFieldRequired('target')" class="field-required">*</span> <HelpTip :title="routeFieldTitle('target', '调度目标')">
          <p>{{ routeFieldDesc('target', '本场景交给哪个目标处理。') }}</p>
          <p><code>llm</code> = OpenAI 兼容模型目标，适合聊天、问答、调业务工具；可接云厂商、本地模型或企业模型网关。</p>
          <p>执行器类 = 外部 agent / worker 异步认领干活，适合代码处理、长任务、专有工具链等场景。</p>
          <p>选项来自「调度目标」注册表。</p>
        </HelpTip></template>
        <el-select v-model="form.target" style="width: 100%">
          <el-option v-for="t in targetOptions" :key="t.name" :value="t.name"
            :label="t.name + (t.description ? '（' + t.description + '）' : '')" :disabled="!t.enabled" />
        </el-select>
      </el-form-item>
      <el-form-item v-if="curTargetNeedsProject">
        <template #label>{{ routeFieldTitle('project', '项目') }} <HelpTip :title="routeFieldTitle('project', '项目')">
          <p>{{ routeFieldDesc('project', '需要本地项目目录的目标使用的项目登记名。') }}</p>
        </HelpTip></template>
        <el-select v-model="form.project" filterable allow-create style="width: 100%" placeholder="在「项目目录」登记后选择">
          <el-option v-for="p in projectNames" :key="p" :value="p" :label="p" />
        </el-select>
      </el-form-item>
      <!-- llm：凭证/模型关联「模型凭证」注册表，不再手拼 JSON -->
      <template v-if="form.target === 'llm'">
        <el-form-item>
          <template #label>模型凭证 <span class="field-required">必填</span> <HelpTip title="模型凭证">
            <p>来自「模型凭证」注册表，密钥只存中枢、调用时注入，任务里不落明文。</p>
            <p>下拉标注的"默认模型"是凭证级缺省；<b>若默认是向量模型（text-embedding-*，给知识库用的），聊天必须在下面显式填对话模型</b>，否则触发时报 LLM 404。</p>
          </HelpTip></template>
          <el-select v-model="llm.credential" filterable allow-create style="width: 100%" placeholder="选择凭证"
            @change="llm.model = ''">
            <el-option v-for="c in credOptions" :key="c.name" :value="c.name"
              :label="c.name + (c.default_model ? '（默认模型 ' + c.default_model + '）' : '')" :disabled="!c.enabled" />
          </el-select>
        </el-form-item>
        <el-form-item>
          <template #label>模型 <HelpTip title="选了凭证为什么这里还能填模型？">
            <p>一把凭证 = 某服务商的一个 key，通常能调它家<b>很多</b>模型；同一凭证也可能被多条路由复用。<b>这里是「本路由用哪个模型」的覆盖</b>：<b>留空就用凭证的默认模型</b>，只有本路由想用别的（比如换成视觉或长文档模型）才在这里选。</p>
            <p>下拉项是该凭证对应平台的<b>常用模型建议</b>，图片/文件等标签只表示模型能力。聚合平台（OpenRouter 等）模型上百，列表只是建议、可直接手填准确 ID——⚠️ OpenRouter 等必须带 <code>org/</code> 前缀（如 <code>qwen/qwen3.7-plus</code>），写裸名会被服务商 400 拒绝。</p>
          </HelpTip></template>
          <el-select v-model="llm.model" filterable allow-create clearable default-first-option class="mono" style="width: 100%"
            :placeholder="curCredDefaultModel ? '留空 = 用凭证默认：' + curCredDefaultModel : '选模型，或手填准确 ID'">
            <el-option-group v-for="g in routeModelGroups" :key="g.label" :label="g.label">
              <el-option v-for="mname in g.models" :key="mname" :value="mname" :label="g.tag ? mname + '  · ' + g.tag : mname" />
            </el-option-group>
          </el-select>
        </el-form-item>
        <el-form-item>
          <template #label>系统提示词 <HelpTip title="系统提示词（可选）">
            <p>这个场景下 AI 的角色与边界：人设、口吻、能答什么不能答什么。如"你是业务系统助手，回答简洁专业，拿不准就说不知道"。</p>
            <p>当前北京时间、工具使用纪律由中枢自动注入，不用写。</p>
          </HelpTip></template>
          <el-input v-model="llm.system_prompt" type="textarea" :rows="3" placeholder="如：你是业务系统助手，回答简洁专业，拿不准就说不知道。" />
        </el-form-item>
        <div class="form-section-title">
          <span>多模态输入策略</span>
          <HelpTip title="多模态输入策略">
            <p>这里定义用户素材进入大脑前的处理方式。图片、语音、文件都走同一套 input 契约：可以由中枢先理解/抽取，也可以直送给具备对应能力的模型或执行器。</p>
            <p>视频等后续素材类型会继续挂在同一个 input 契约下扩展；当前版本不开放半成品视频开关。</p>
          </HelpTip>
        </div>
        <el-form-item>
          <template #label>图片策略 <HelpTip title="图片输入策略">
            <p>定义用户发图时中枢如何处理图片。主模型负责推理和工具编排；图片理解可以交给单独模型，也可以直送给具备多模态能力的主模型。</p>
            <p>不开启图片策略时，图片仍会作为用户附件留痕；是否能直接理解取决于主模型和执行器自身能力。</p>
          </HelpTip></template>
          <el-switch v-model="vis.on" active-text="启用图片策略" />
        </el-form-item>
        <template v-if="vis.on">
          <el-form-item label="图片模型凭证">
            <el-select v-model="vis.credential" filterable allow-create clearable style="width: 100%" placeholder="留空 = 复用上面的对话凭证" @change="vis.model = ''">
              <el-option v-for="c in credOptions" :key="c.name" :value="c.name"
                :label="c.name + (c.default_model ? '（默认模型 ' + c.default_model + '）' : '')" :disabled="!c.enabled" />
            </el-select>
          </el-form-item>
          <el-form-item>
            <template #label>图片模型 <HelpTip v-if="visCredProviderFree" title="图片模型 ID"><p>可手填平台提供的完整模型 ID，例如 OpenRouter 的 <code>org/model</code>。</p></HelpTip></template>
            <el-select v-model="vis.model" filterable allow-create clearable default-first-option class="mono" style="width: 100%"
              :placeholder="visCredDefaultModel ? '留空 = 用凭证默认：' + visCredDefaultModel : '选图片理解模型，或手填准确 ID'">
              <el-option-group v-for="g in visionModelGroups" :key="g.label" :label="g.label">
                <el-option v-for="mname in g.models" :key="mname" :value="mname" :label="g.tag ? mname + '  · ' + g.tag : mname" />
              </el-option-group>
            </el-select>
          </el-form-item>
          <el-form-item>
            <template #label>接入方式 <HelpTip title="图片怎么交给大脑">
              <p><b>见图工具（推荐）</b>：大脑按需调 <code>see_image</code> 看图，适合“纯文本强工具模型 + 图片模型”的组合。</p>
              <p><b>前置识图</b>：每次先把图识别成文字再交给大脑，确定性最高，但每张图都会识图（成本略高）。</p>
              <p><b>直送大脑</b>：图直接喂主模型，适合主模型本身具备图片理解能力的场景。</p>
            </HelpTip></template>
            <el-radio-group v-model="vis.mode">
              <el-radio-button value="tool">见图工具</el-radio-button>
              <el-radio-button value="prepass">前置识图</el-radio-button>
              <el-radio-button value="inline">直送大脑</el-radio-button>
            </el-radio-group>
          </el-form-item>
          <el-form-item v-if="vis.mode === 'tool'">
            <template #label>单任务看图次数上限 <HelpTip title="看图次数上限"><p>see_image 调用上限（不占业务工具的 max_calls）</p></HelpTip></template>
            <el-input-number v-model="vis.max_calls" :min="1" :max="30" />
          </el-form-item>
        </template>
        <el-form-item>
          <template #label>语音策略 <HelpTip title="语音输入策略">
            <p>定义用户发语音时中枢如何处理音频。可以先转写为文字进入知识、工具和审计链路，也可以直送给具备语音理解能力的模型或执行器。</p>
            <p>不开启语音策略时，语音只作为附件留痕，并明确请用户改用文字；中枢不会猜测内容或盲目直送主模型。</p>
          </HelpTip></template>
          <el-switch v-model="voice.on" active-text="启用语音策略" />
        </el-form-item>
        <template v-if="voice.on">
          <el-form-item>
            <template #label>接入方式 <HelpTip title="语音怎么交给大脑">
              <p><b>中枢先转写</b>：调用专用语音模型，把语音变成文字后进入路由、知识、工具和审计链路。</p>
              <p><b>直送大脑</b>：音频作为媒体输入直接交给主模型或执行器，适合接入方已有语音理解模型的场景。</p>
            </HelpTip></template>
            <el-radio-group v-model="voice.mode">
              <el-radio-button value="transcribe">中枢先转写</el-radio-button>
              <el-radio-button value="inline">直送大脑</el-radio-button>
            </el-radio-group>
          </el-form-item>
          <template v-if="voice.mode === 'transcribe'">
            <el-form-item>
              <template #label>语音接口 <HelpTip title="语音模型的调用协议">
                <p><b>传统转写接口</b>：使用 <code>/audio/transcriptions</code> 上传音频文件，适合 Whisper 等兼容实现。</p>
                <p><b>对话音频接口</b>：使用 <code>/chat/completions</code> 的 <code>input_audio</code>，适合 Qwen3-ASR 等兼容实现。</p>
              </HelpTip></template>
              <el-select v-model="voice.protocol" style="width: 100%">
                <el-option value="transcriptions" label="传统转写接口（/audio/transcriptions）" />
                <el-option value="chat_input_audio" label="对话音频接口（/chat/completions + input_audio）" />
              </el-select>
            </el-form-item>
            <el-form-item label="语音模型凭证">
              <el-select v-model="voice.credential" filterable allow-create clearable style="width: 100%" placeholder="留空 = 复用上面的对话凭证" @change="voice.model = ''">
                <el-option v-for="c in credOptions" :key="c.name" :value="c.name"
                  :label="c.name + (c.default_model ? '（默认模型 ' + c.default_model + '）' : '')" :disabled="!c.enabled" />
              </el-select>
            </el-form-item>
            <el-form-item>
              <template #label>语音模型 <HelpTip v-if="voiceCredProviderFree" title="语音模型 ID"><p>可手填平台提供的完整模型 ID，例如 OpenRouter 的 <code>org/model</code>。</p></HelpTip></template>
              <el-select v-model="voice.model" filterable allow-create clearable default-first-option class="mono" style="width: 100%"
                :placeholder="voiceCredDefaultModel ? '留空 = 用凭证默认：' + voiceCredDefaultModel : '选语音模型，或手填准确 ID'">
                <el-option-group v-for="g in voiceModelGroups" :key="g.label" :label="g.label">
                  <el-option v-for="mname in g.models" :key="mname" :value="mname" :label="g.tag ? mname + '  · ' + g.tag : mname" />
                </el-option-group>
              </el-select>
            </el-form-item>
          </template>
          <el-form-item>
            <template #label>单段大小上限（MB） <HelpTip title="语音大小上限"><p>默认 12MB。</p></HelpTip></template>
            <el-input-number v-model="voice.max_bytes_mb" :min="1" :max="50" />
          </el-form-item>
        </template>
        <el-form-item>
          <template #label>文件策略 <HelpTip title="文件输入策略">
            <p>定义用户上传 PDF、Word、Excel、CSV、TSV、TXT、Markdown、JSON、日志等文件时中枢如何处理。文本型 PDF、DOCX 和常见文本文件可本地抽取；扫描件、复杂表格/PPT/压缩包建议走 OCR、文件模型或业务解析器。</p>
            <p>不开启文件策略时，文件只作为附件留痕，不参与大脑上下文。</p>
          </HelpTip></template>
          <el-switch v-model="fileInput.on" active-text="启用文件策略" />
        </el-form-item>
        <template v-if="fileInput.on">
          <el-form-item>
            <template #label>接入方式 <HelpTip title="文件怎么交给大脑">
              <p><b>中枢抽取文本</b>：适合文本型 PDF、DOCX、TXT、Markdown、CSV、TSV、JSON、HTML、日志、配置、SQL 等；不可抽取的文件会明确提示，而不是伪装已读懂。</p>
              <p><b>抽取后摘要</b>：先抽取文本，再用文件模型压缩成摘要，适合较长文档。</p>
              <p><b>直送大脑</b>：保留文件链接给具备文件读取能力的模型或执行器。注意很多 OpenAI-compatible Chat API 不能直接读取 PDF。</p>
            </HelpTip></template>
            <el-radio-group v-model="fileInput.mode">
              <el-radio-button value="extract">中枢抽取文本</el-radio-button>
              <el-radio-button value="summarize">抽取后摘要</el-radio-button>
              <el-radio-button value="inline">直送大脑</el-radio-button>
            </el-radio-group>
          </el-form-item>
          <template v-if="fileInput.mode === 'summarize' || fileInput.mode === 'inline'">
            <el-form-item label="文件模型凭证">
              <el-select v-model="fileInput.credential" filterable allow-create clearable style="width: 100%" placeholder="留空 = 复用上面的对话凭证" @change="fileInput.model = ''">
                <el-option v-for="c in credOptions" :key="c.name" :value="c.name"
                  :label="c.name + (c.default_model ? '（默认模型 ' + c.default_model + '）' : '')" :disabled="!c.enabled" />
              </el-select>
            </el-form-item>
            <el-form-item>
              <template #label>文件模型 <HelpTip v-if="fileCredProviderFree" title="文件模型 ID"><p>可手填平台提供的完整模型 ID，例如 OpenRouter 的 <code>org/model</code>。</p></HelpTip></template>
              <el-select v-model="fileInput.model" filterable allow-create clearable default-first-option class="mono" style="width: 100%"
                :placeholder="fileCredDefaultModel ? '留空 = 用凭证默认：' + fileCredDefaultModel : '选文件/长文档模型，或手填准确 ID'">
                <el-option-group v-for="g in fileModelGroups" :key="g.label" :label="g.label">
                  <el-option v-for="mname in g.models" :key="mname" :value="mname" :label="g.tag ? mname + '  · ' + g.tag : mname" />
                </el-option-group>
              </el-select>
            </el-form-item>
          </template>
          <el-form-item>
            <template #label>单文件大小上限（MB） <HelpTip title="文件大小上限"><p>默认 20MB。</p></HelpTip></template>
            <el-input-number v-model="fileInput.max_bytes_mb" :min="1" :max="100" />
          </el-form-item>
          <el-form-item v-if="fileInput.mode !== 'inline'">
            <template #label>注入字符上限 <HelpTip title="文件注入字符上限"><p>默认 24000 字符，按文件数自动分配。</p></HelpTip></template>
            <el-input-number v-model="fileInput.max_chars" :min="1000" :max="200000" :step="1000" />
          </el-form-item>
        </template>
      </template>
      <el-form-item v-else>
        <template #label>{{ routeFieldTitle('target_config', '自定义配置') }} <HelpTip :title="routeFieldTitle('target_config', '目标配置')">
          <p>{{ routeFieldDesc('target_config', '传给目标适配器的结构化配置。') }}</p>
          <p>执行器通道的自定义配置，原样传给执行器适配器解析；不需要就留空。</p>
        </HelpTip></template>
        <el-input v-model="form.target_config" type="textarea" :rows="2" class="mono" placeholder="{}" />
      </el-form-item>
      <el-form-item>
        <template #label>执行行为提示 <HelpTip title="执行行为提示">
          <p>中枢把所选要求写入模型或执行器的提示词：只读要求只查询与分析；常规读写允许处理业务变更；不附加限制则不增加这层行为要求。</p>
          <p>这里不授予任何工具权限，也不能保证模型或执行器遵守要求。强制限制仍由工具范围、业务侧授权、审批规则和执行器沙箱分别执行。</p>
          <p>此项是提示词约束，不是强制授权或沙箱。实际可调用工具、写操作与审批要求请查看「工具治理」，并由业务系统校验权限。</p>
        </HelpTip></template>
        <el-select v-model="form.permission" style="width: 100%">
          <el-option value="readonly" label="只读（提示词约束）" />
          <el-option value="readwrite" label="常规读写（提示词约束）" />
          <el-option value="full" label="不附加行为限制" />
        </el-select>
      </el-form-item>
      <el-form-item v-if="form.target !== 'llm'">
        <template #label>{{ routeFieldTitle('profile', '角色档') }} <HelpTip :title="routeFieldTitle('profile', '角色档')">
          <p>{{ routeFieldDesc('profile', '执行器可选的角色档或任务模板。') }}</p>
          <p>执行器侧可选的角色档（profile），比如结构化输出、某类专业任务模板。它管“以什么角色、按什么 schema 干活”，<b>跟上面的「执行行为提示」是两回事</b>。</p>
          <p><b>非必填，留空即可。</b>下拉里是服务当前 target 的在线执行器自报的档，也可手填。执行器是否支持 profile，由该执行器自己的适配器决定。</p>
        </HelpTip></template>
        <el-select v-model="form.profile" filterable allow-create clearable default-first-option style="width: 100%" placeholder="选择或填写角色档（可选）">
          <el-option v-for="p in profileOptions" :key="p.name" :value="p.name" :label="p.name + (p.by.length ? ` · 来自 ${p.by.join('、')}` : '（手填 · 本 target 在线池暂未上报此档）')" />
        </el-select>
      </el-form-item>
      <el-form-item>
        <template #label>{{ routeFieldTitle('session_policy', '会话连续性') }} <span class="scope-tag">· 仅 /run API 触发</span> <span v-if="routeFieldRequired('session_policy')" class="field-required">*</span> <HelpTip :title="routeFieldTitle('session_policy', '会话连续性')">
          <p>{{ routeFieldDesc('session_policy', '仅 /run API 直接触发生效，控制业务触发多次调用是否接续同一会话。') }}</p>
          <p>控制<b>用 /run API 触发本路由</b>时，多次调用之间要不要接续同一会话：</p>
          <p><code>new</code> 每次独立；<code>per_key</code> 按 metadata 某字段值各自续聊；<code>fixed</code> 全路由共用一条常驻会话；<code>passthrough</code> 会话 id 由业务侧在 /run 里直接给，中枢转发该 ID，未提供时新建会话。</p>
          <p><b>聊天入口与渠道入站不读此项</b>——它们天然按访客/用户各自续聊，多会话用聊天 body 的 <code>thread_id</code> 切分。</p>
        </HelpTip>
          <el-tooltip v-if="sessionPolicyBindings.inert" placement="top" effect="dark"
            :content="`本路由正被 ${sessionPolicyBindings.label} 使用；这些入口自动按访客/用户续聊，本项对它们无效，仅 /run API 直接触发时生效。`">
            <el-icon class="field-warning"><WarningFilled /></el-icon>
          </el-tooltip>
        </template>
        <el-select v-model="form.session_policy" style="width: 100%">
          <el-option value="new" label="new（每次新会话，默认）" />
          <el-option value="per_key" label="per_key（按字段值续聊）" />
          <el-option value="fixed" label="fixed（全路由共用会话）" />
          <el-option value="passthrough" label="passthrough（业务侧提供会话 ID）" />
        </el-select>
      </el-form-item>
      <el-form-item v-if="form.session_policy === 'per_key'">
        <template #label>{{ routeFieldTitle('session_key_field', '会话键字段') }} <HelpTip :title="routeFieldTitle('session_key_field', '会话键字段')">
          <p>{{ routeFieldDesc('session_key_field', '从 metadata 中读取该字段作为会话键。') }}</p>
        </HelpTip></template>
        <el-input v-model="form.session_key_field" placeholder="如 ticket_id" class="mono" />
      </el-form-item>
      <el-form-item v-if="form.session_policy === 'passthrough'">
        <template #label>{{ routeFieldTitle('session_key_field', '会话 ID 字段') }} <HelpTip :title="routeFieldTitle('session_key_field', '会话 ID 字段')">
          <p>{{ routeFieldDesc('session_key_field', '从 metadata 中读取该字段作为会话键。') }}</p>
          <p>业务调用 <code>/run</code> 时携带 <code>metadata.{{ form.session_key_field || 'session_id' }}</code> 即可接续该会话，省略则新建会话。业务系统自行维护这个 ID。</p>
        </HelpTip></template>
        <el-input v-model="form.session_key_field" placeholder="留空即用 session_id" class="mono" />
      </el-form-item>
      <el-form-item v-if="form.session_policy === 'fixed'">
        <template #label>{{ routeFieldTitle('session_fixed_id', '固定会话 ID') }} <HelpTip :title="routeFieldTitle('session_fixed_id', '固定会话 ID')">
          <p>{{ routeFieldDesc('session_fixed_id', '固定会话标识；留空时可由运行期自动创建。') }}</p>
        </HelpTip></template>
        <el-input v-model="form.session_fixed_id" class="mono" />
      </el-form-item>
      <el-form-item>
        <template #label>对话记忆 <HelpTip title="对话记忆（喂多少历史给 AI）">
          <p>每次派发前，中枢从对话总账装配最近若干轮历史注入上下文（<b>无状态大脑每轮装、有状态大脑仅会话首轮装</b>）。</p>
          <p><b>逐字条数 / 字符预算</b>：保留最近多少条原文、总字符上限（两者取先到者，单条超长自动截断）。</p>
          <p><b>滚动摘要</b>：开启后，更早的对话在累计超阈值时由轻模型<b>异步</b>压成结构化摘要（关键事实/决策/待办/偏好），连同最近逐字一起喂——这样最初几轮的内容也不会被遗忘。摘要在后台进行，<b>不拖慢回复</b>；失败自动降级为仅逐字窗口。</p>
        </HelpTip></template>
        <div class="inline-row">
          <span class="muted">最近</span><el-input-number v-model="mem.recent_messages" :min="1" :max="50" />
          <span class="muted">条逐字 · 预算</span><el-input-number v-model="mem.recent_budget_chars" :min="200" :max="20000" :step="500" /><span class="muted">字符</span>
        </div>
      </el-form-item>
      <el-form-item label="滚动摘要">
        <el-switch v-model="mem.summary_enabled" />
      </el-form-item>
      <el-form-item v-if="mem.summary_enabled" label="摘要触发">
        <div class="inline-row">
          <span class="muted">未摘对话超</span><el-input-number v-model="mem.summary_trigger_chars" :min="500" :max="40000" :step="500" /><span class="muted">字符时压缩，保留最近</span>
          <el-input-number v-model="mem.summary_keep_recent" :min="0" :max="40" /><span class="muted">条逐字不压</span>
        </div>
      </el-form-item>
      <el-form-item v-if="mem.summary_enabled">
        <template #label>摘要模型 <HelpTip title="摘要模型（可选）">
          <p>压缩用的模型，建议用便宜快的（如 <code>qwen-turbo</code>）。留空 = 复用本路由凭证的默认模型。</p>
          <p>摘要在后台异步进行，不影响回复速度；其凭证沿用本路由 llm 的「模型凭证」。</p>
        </HelpTip></template>
        <el-input v-model="mem.summary_model" placeholder="留空=用本路由凭证默认模型" class="mono" />
      </el-form-item>
      <el-collapse><el-collapse-item title="本地智能体运行设置（高级）" name="agent-runtime">
      <el-form-item>
        <template #label>本地 Agent Runtime <HelpTip title="本地 Agent Runtime">
          <p>日常接入请使用“本地智能体 → 接入配置”。补充指令和从路由系统提示词提取的内容会一起下发给本地 Agent。</p>
          <p>开启后，已通过业务网页授权的本地 Agent 可以读取本路由的安全运行档、会话记忆和按需工具定义，并在本地完成编排。</p>
          <p>它仍复用 <code>tools.agent_direct</code> 的工具授权与审批治理；这里只配置本地编排补充指令和每轮主动披露数量，不会返回模型凭证或工具源密钥。</p>
        </HelpTip></template>
        <el-switch v-model="agentClient.enabled" @change="agentClient.configured = true" />
      </el-form-item>
      <template v-if="agentClient.enabled">
        <el-form-item label="本地编排补充指令">
          <el-input v-model="agentClient.instructions" type="textarea" :rows="4" maxlength="20000" show-word-limit
            placeholder="输入本地 Agent 的补充规则（可选）" @input="agentClient.configured = true" />
        </el-form-item>
        <el-form-item>
          <template #label>每轮主动工具数 <HelpTip title="每轮主动工具数"><p>每轮只返回最相关的完整 typed tools；其余授权能力可通过搜索按需发现，避免全量 schema 撑大上下文。</p></HelpTip></template>
          <el-input-number v-model="agentClient.active_tool_limit" :min="1" :max="12" @change="agentClient.configured = true" />
        </el-form-item>
      </template>
      </el-collapse-item></el-collapse>
      <el-form-item>
        <template #label>成本预算闸 <HelpTip title="成本预算闸">
          <p>按本路由在指定窗口内的历史用量做入口硬限。达到成本或 token 上限后，新任务会直接记为 <code>rejected</code>，不会再进入模型、执行器或工具链路。</p>
          <p>这里是场景级预算；接入方页还可以配置调用方级预算。两边任一命中都会拒绝。</p>
        </HelpTip></template>
        <el-switch v-model="budget.enabled" />
      </el-form-item>
      <template v-if="budget.enabled">
        <el-form-item label="预算窗口">
          <el-radio-group v-model="budget.window">
            <el-radio-button value="hour">每小时</el-radio-button>
            <el-radio-button value="day">每天</el-radio-button>
            <el-radio-button value="month">每月</el-radio-button>
          </el-radio-group>
        </el-form-item>
        <el-form-item>
          <template #label>硬限 <HelpTip title="预算硬限"><p>两个都为空等于不设硬限；任一达到上限即拒绝新任务。</p></HelpTip></template>
          <div class="inline-row">
            <span class="muted">成本 USD</span><el-input-number v-model="budget.hard_cost_usd" :min="0" :step="0.1" :precision="4" />
            <span class="muted">Token</span><el-input-number v-model="budget.hard_tokens" :min="0" :step="1000" />
          </div>
        </el-form-item>
      </template>
        </el-tab-pane>
        <el-tab-pane label="受众" name="audience">
      <el-form-item>
        <template #label>受众策略 <HelpTip title="受众策略">
          <p>定义哪些主体能进入这条路由，以及 <code>route=auto</code> 是否可以把请求分诊到这里。</p>
          <p>业务侧应在 <code>metadata.principal</code> 声明 <code>id/tenant/roles/audience</code>。这里是 AI 车道闸，不替代业务自己的权限表。</p>
        </HelpTip></template>
        <div class="inline-row">
          <el-switch v-model="au.enabled" active-text="启用受众闸" />
          <el-switch v-model="au.auto" active-text="参与自动分诊" />
          <el-switch v-model="au.anonymous" active-text="允许匿名" />
        </div>
      </el-form-item>
      <el-form-item>
        <template #label>自动分诊 <HelpTip title="自动分诊">
          <p><code>route=auto</code> 只会选择已开启自动分诊或配置了关键词的路由。</p>
          <p>多个候选同分时会返回 409，不随机分配；用优先级或关键词拉开分数。</p>
        </HelpTip></template>
        <div class="inline-row">
          <span class="muted">优先级</span><el-input-number v-model="au.priority" :min="-1000" :max="1000" />
        </div>
        <el-select v-model="au.keywords" multiple filterable allow-create default-first-option style="width: 100%; margin-top: 8px" placeholder="关键词，如 查询 / 创建 / 统计">
          <el-option v-for="k in au.keywords" :key="k" :value="k" :label="k" />
        </el-select>
      </el-form-item>
      <el-form-item label="允许接入方">
        <el-select v-model="au.clients" multiple filterable allow-create default-first-option style="width: 100%" placeholder="空 = 不限制接入方">
          <el-option v-for="c in clients" :key="c.app_id" :value="c.app_id" :label="c.name ? c.app_id + '（' + c.name + '）' : c.app_id" />
        </el-select>
      </el-form-item>
      <el-form-item label="允许渠道">
        <el-select v-model="au.channels" multiple filterable allow-create default-first-option style="width: 100%" placeholder="空 = 不限制渠道">
          <el-option v-for="c in channels" :key="c.name" :value="c.name" :label="c.name + '（' + c.kind + '）'" />
        </el-select>
      </el-form-item>
      <el-form-item label="允许租户">
        <el-select v-model="au.tenants" multiple filterable allow-create default-first-option style="width: 100%" placeholder="留空不限租户" />
      </el-form-item>
      <el-form-item label="允许角色">
        <el-select v-model="au.roles" multiple filterable allow-create default-first-option style="width: 100%" placeholder="留空不限角色" />
      </el-form-item>
      <el-form-item label="允许主体">
        <el-select v-model="au.principals" multiple filterable allow-create default-first-option style="width: 100%" placeholder="留空不限主体" />
      </el-form-item>
      <el-form-item label="允许受众类型">
        <el-select v-model="au.audiences" multiple filterable allow-create default-first-option style="width: 100%" placeholder="留空不限受众" />
      </el-form-item>
        </el-tab-pane>
        <el-tab-pane label="知识" name="knowledge">
      <el-form-item>
        <template #label>知识注入 <HelpTip title="知识注入（可选，可绑多个库）">
          <p>每次派发前，中枢会从所选知识库中查找与问题相关的片段供 AI 引用。留空时不注入。</p>
          <p>一次检索涉及多个库时会合并结果。向量模型不同时，相似度不宜直接比较。建议选择主题相关、向量模型一致的知识库。</p>
        </HelpTip></template>
        <el-select v-model="kn.kb_ids" multiple filterable clearable style="width: 100%" placeholder="不注入（可多选）" aria-label="知识注入">
          <el-option v-for="k in kbOptions" :key="k.kb_id" :value="k.kb_id" :label="k.kb_id + (k.name ? '（' + k.name + '）' : '')" />
        </el-select>
        <div v-if="canPreviewSaved" class="saved-preview">
          <el-button link type="primary" @click="previewKey = form.route_key">路由试查</el-button>
          <span class="muted">使用已保存的配置</span>
        </div>
      </el-form-item>
      <KnowledgeScopeFields v-if="kn.kb_ids.length || kn.scopes === null || kn.scopes.length"
        v-model="kn.scopes" :selected="kn.kb_ids" :bases="kbOptions" />
      <div v-if="kn.kb_ids.length" class="retrieval-grid">
        <el-form-item>
          <template #label>知识回答策略 <HelpTip title="资料能支持哪些结论">
            <p><b>辅助参考</b> 沿用原有方式，允许综合模型知识和检索资料。</p>
            <p><b>优先依据</b> 按问题逐项回答，业务规则以适用资料为准，实时事实需要本轮业务回执。缺少依据时说明限制，通用建议单独标明。</p>
            <p><b>严格依据</b> 托管 llm 在显示前核对每项结论的资料编号和原文摘录，或核对本轮成功业务回执。未通过的内容不展示。需要等待完整回答，不展示富文本卡片。摘录匹配无法证明语义一定正确。</p>
            <p>外部 Agent 自行生成回答时只收到策略指引，中枢无法核对其最终输出。对比效果请先保存，再打开路由试查。</p>
          </HelpTip></template>
          <el-radio-group v-model="kn.answer_policy" aria-label="知识回答策略">
            <el-radio-button v-for="(name, value) in answerPolicies" :key="value" :value="value"
              :disabled="value === 'strict' && form.target !== 'llm'">{{ name }}</el-radio-button>
          </el-radio-group>
        </el-form-item>
        <el-form-item>
          <template #label>网页引用展示 <HelpTip title="网页助手引用">
            <p>自动展示本轮资料编号和来源。关闭时网页助手等完整回答返回后隐藏编号及来源，后台仍保留引用记录。其他渠道和历史消息沿用各自的展示方式。</p>
          </HelpTip></template>
          <el-radio-group v-model="kn.show_citations" aria-label="网页引用展示">
            <el-radio-button :value="true">自动展示</el-radio-button>
            <el-radio-button :value="false">关闭</el-radio-button>
          </el-radio-group>
        </el-form-item>
        <el-form-item>
          <template #label>检索方式 <HelpTip title="向量与混合检索">
            <p><b>向量检索</b>按语义相似度查找。原有路由默认沿用此方式。</p>
            <p><b>混合检索</b>在向量结果之外加入关键词命中，按两路名次合并。适合查询型号、字段名和错误码。</p>
            <p>可先在「知识库」的「检索对比」中试用，不影响已保存的路由。</p>
          </HelpTip></template>
          <el-radio-group v-model="kn.retrieval" aria-label="检索方式">
            <el-radio-button value="vector">向量检索</el-radio-button>
            <el-radio-button value="hybrid">混合检索</el-radio-button>
          </el-radio-group>
        </el-form-item>
        <KnowledgeRerankFields v-model="kn.rerank" :credentials="rankers" @refresh="loadDependencies" />
        <el-form-item>
          <template #label>检索条数 <HelpTip title="检索条数">
            <p>片段注入时控制最终返回的片段数，最多 20 段。整篇注入时至少取前 8 个候选片段再按文档去重。</p>
          </HelpTip></template>
          <el-input-number v-model="kn.top_k" :min="1" :max="20" :precision="0" aria-label="检索条数" />
        </el-form-item>
        <el-form-item>
          <template #label>向量最低相关度 <HelpTip title="向量最低相关度">
            <p>取值 0 到 1，只过滤向量结果。混合检索中，向量得分低于此值的片段仍可能通过关键词命中。</p>
          </HelpTip></template>
          <el-input-number v-model="kn.min_score" :min="0" :max="1" :step="0.05" :precision="2" aria-label="向量最低相关度" />
        </el-form-item>
      </div>
      <el-form-item v-if="kn.kb_ids.length">
        <template #label>注入方式 <HelpTip title="片段 vs 整篇">
          <p><b>片段注入</b>（默认）：只把命中的几个文本块给 AI——省 token，适合 FAQ、长手册这类"一问一两个知识点"的库。</p>
          <p><b>整篇注入</b>：命中后回带<b>整篇原文</b>（含截图链接）给 AI。适合操作指南、产品文档这类"一篇一主题、图文步骤"的短文档——命中一个薄片段不够用，整篇才有完整步骤，截图也能随原文带回渲染。</p>
          <p>整篇注入会按命中去重到最多几篇父文档（默认 4 篇，单篇超长截断），比片段更耗 token，但回答更完整。</p>
        </HelpTip></template>
        <el-radio-group v-model="kn.inject">
          <el-radio value="chunk">片段（默认）</el-radio>
          <el-radio value="doc">整篇</el-radio>
        </el-radio-group>
      </el-form-item>
      <el-form-item v-if="kn.kb_ids.length && kn.inject === 'doc'" label="整篇篇数上限">
        <el-input-number v-model="kn.max_docs" :min="1" :max="20" />
      </el-form-item>
      <el-form-item v-if="kn.kb_ids.length">
        <template #label>页面感知检索 <HelpTip title="页面感知检索（按访客当前页面偏置）">
          <p>开启后，未指定知识范围的网页提问会带上当前页登记的名称和说明，帮助查找相关文档。明确命中知识范围时按问题本身检索。</p>
          <p>仅对<b>命中页面登记</b>的网页聊天生效；API 或渠道入站等无页面上下文的触发自动不受影响。</p>
        </HelpTip></template>
        <el-switch v-model="kn.page_boost" />
      </el-form-item>
        </el-tab-pane>
        <el-tab-pane label="送达" name="delivery">
      <el-form-item>
        <template #label>送达 <HelpTip title="送达（结果怎么推出去）">
          <p>任务结束后把结果推出去，<b>成功、失败都会回调</b>（失败只回调 webhook，不推人渠道）。</p>
          <p><code>webhook</code> = 中枢签名 POST 到业务回调地址，载荷、验签和重试规范见官网「开发文档」。</p>
          <p><code>渠道直推</code> = 中枢内置，任务跑完<b>自动经某渠道把结果推给指定用户</b>，等于"中枢替业务自动调一次 /send"。收件人由触发时 metadata 的某字段动态给，一条路由即可服务多人。</p>
          <p>自定义渠道 = 已注册的 <code>*-notify</code> 执行器承接。</p>
          <p>聊天入口触发：首跑同步回复、不投递；<b>审批意图通过后的重跑走本送达回流</b>。</p>
        </HelpTip></template>
        <el-select v-model="dv.type" filterable allow-create clearable style="width: 100%" placeholder="不推送">
          <el-option value="webhook" label="webhook（签名回调）" />
          <el-option value="channel" label="渠道直推" />
          <el-option v-for="n in notifyChannels" :key="n.value" :value="n.value" :label="n.label" />
        </el-select>
      </el-form-item>
      <el-form-item v-if="dv.type === 'webhook'" label="回调地址">
        <el-input v-model="dv.url" placeholder="https://your-system.example.com/callback" class="mono" />
      </el-form-item>
      <template v-else-if="dv.type === 'channel'">
        <el-form-item label="推送渠道">
          <el-select v-model="dv.channel" filterable allow-create clearable style="width: 100%" placeholder="选一个渠道">
            <el-option v-for="c in channels" :key="c.name" :value="c.name"
              :label="c.name + '（' + (c.kind === 'wecom' ? '企业微信' : c.kind) + '）'" :disabled="c.enabled === false" />
          </el-select>
        </el-form-item>
        <el-form-item>
          <template #label>收件人字段 <HelpTip title="收件人字段"><p>值支持单个 id、数组或 <code>"A|B|C"</code> 推给多人；中枢按它定位收件人，不写死在路由上。</p></HelpTip></template>
          <el-input v-model="dv.to_field" placeholder="如 channel_user_id" class="mono" />
        </el-form-item>
        <el-form-item label="后备收件人">
          <el-input v-model="dv.to" placeholder="渠道原生 id；多人用 A|B|C" class="mono" />
        </el-form-item>
      </template>
      <template v-else-if="dv.type">
        <el-form-item label="收件人字段">
          <el-input v-model="dv.to_field" placeholder="如 channel_user_id" class="mono" />
        </el-form-item>
        <el-form-item label="后备收件人">
          <el-input v-model="dv.to" class="mono" />
        </el-form-item>
      </template>
      <el-form-item>
        <template #label>重试 <HelpTip title="重试（仅瞬时失败）">
          <p>只对网络 / 超时 / 5xx 等瞬时失败按间隔重排；配置类错误（模型名不存在等）不重试——重试也不会好。0 = 不重试。</p>
        </HelpTip></template>
        <div class="inline-row">
          <el-input-number v-model="rt.max" :min="0" :max="5" />
          <template v-if="rt.max > 0"><span class="muted">次，间隔</span>
            <el-input-number v-model="rt.backoff_ms" :min="1000" :max="600000" :step="1000" /><span class="muted">ms</span></template>
        </div>
      </el-form-item>
        </el-tab-pane>
        <el-tab-pane label="工具治理" name="tools">
      <div class="tool-sources-head">
        <span>业务工具源 <HelpTip title="工具（Agent 的手）">
          <p>一条路由可以接入多个业务系统。每个工具源分别按 scope 勾选放行范围，Agent 即可跨系统查询或操作。<b>建议先只放只读 scope 跑通，再逐步放开写权限</b>。</p>
          <p>风险闸：标 high / 需确认的调用会先冻结为审批意图；业务侧或控制台兜底批准后，任务按原调用快照自动重跑执行。</p>
        </HelpTip></span>
        <el-button @click="addToolSource">添加工具源</el-button>
      </div>
      <div v-if="!tl.sources.length" class="muted tool-sources-empty">未挂载业务工具源</div>
      <div v-for="(source, index) in tl.sources" :key="source.form_key" class="tool-source-editor">
        <div class="tool-source-editor__head"><b>工具源 {{ index + 1 }}</b><el-button link type="danger" @click="removeToolSource(index)">移除</el-button></div>
        <el-form-item label="工具源">
          <el-select v-model="source.provider" filterable allow-create clearable style="width: 100%" placeholder="选择工具源" @change="onProviderChange(source)">
            <el-option v-for="p in providerOptions" :key="p.name" :value="p.name"
              :label="p.name + (p.description ? '（' + p.description + '）' : '')" :disabled="!p.enabled" />
          </el-select>
        </el-form-item>
        <el-form-item v-if="source.provider">
          <template #label>放行范围 <HelpTip title="放行范围（scope 白名单）">
            <p>来自该工具源派生的工具清单，按 scope 整组放行（选项里列了每个 scope 覆盖哪些工具）。没勾的 scope 对 AI 完全不可见——这是第一道也是最硬的一道闸。</p>
            <p><b><code>*</code> 全部放行</b>：免维护——工具源以后新增接口自动对本路由生效，不用再回中枢加 scope。代价是新工具会自动暴露，<b>但写操作仍受逐工具治理</b>（标「需主体」的匿名访客看不到、标 high/需确认的仍先形成审批意图），安全闸不因 <code>*</code> 失效。自部署、工具源可信时推荐用它。</p>
          </HelpTip></template>
          <el-select v-model="source.allow" multiple filterable allow-create style="width: 100%" placeholder="选择放行的 scope" :loading="source.scopesLoading">
            <el-option value="*" label="* 全部放行（含后续新增工具）" />
            <el-option v-for="sc in source.scopeOptions" :key="sc.scope" :value="sc.scope" :label="sc.scope + '（' + sc.names.join(' / ') + '）'" />
          </el-select>
        </el-form-item>
        <el-form-item v-if="source.provider">
          <template #label>操作主体字段 <HelpTip title="操作主体字段（字段名 subject_field）：操作主体从哪取">
            <p>指向任务 metadata 的哪个键取"操作人"。<b>通常留空</b>：默认取 <code>visitor_uid</code>——聊天访客票据验签通过后由中枢写入的标准字段。</p>
            <p>仅 API 触发方想用别的字段名（如 <code>operator_uid</code>）才需要选 / 填；配了别的字段也不影响聊天——取不到时 <code>visitor_uid</code> 永远兜底，已验签身份不会丢。</p>
            <p>业务系统侧无需关心此名字——它收到的是 <code>X-Bailing-On-Behalf-Of</code> 头里的用户 ID 值（票据 uid 原样透传）。标「需主体」的工具拿不到主体不会暴露给 AI。</p>
          </HelpTip></template>
          <el-select v-model="source.subject_field" filterable allow-create clearable default-first-option style="width: 100%"
            placeholder="默认 visitor_uid">
            <el-option value="visitor_uid" label="visitor_uid（聊天身份，默认）" />
            <el-option value="operator_uid" label="operator_uid（API 操作人）" />
          </el-select>
        </el-form-item>
      </div>
      <template v-if="agentClient.enabled || agentDirect.configured || agentDirect.enabled">
      <el-collapse><el-collapse-item title="本地智能体工具设置（高级）" name="agent-direct">
      <div class="form-section-title agent-direct-title">
        <span>本地 Agent 直连工具</span>
        <HelpTip title="本地 Agent 直连工具">
          <p>仅用于已通过业务身份授权的本地 Agent Runtime。本地 Agent 负责编排，中枢仍在每次调用时执行路由、主体、ACC 风险与审批治理。</p>
          <p>开启后只读工具按上方 scope 白名单自动可见；写工具还必须在下方按精确 <code>operationId</code> 再授权，不接受 <code>*</code>。</p>
          <p>这里只放行本地 Agent 工具面，不会把工具源密钥或模型凭证下发到本地。</p>
        </HelpTip>
      </div>
      <el-form-item label="允许本地 Agent 直调">
        <el-switch v-model="agentDirect.enabled" @change="agentDirect.configured = true" />
      </el-form-item>
      <el-alert v-if="agentClient.enabled && !agentDirect.enabled" class="agent-direct-alert" type="warning" :closable="false" show-icon
        title="本地 Agent Runtime 已开启，但直连工具面未开启；本地 Agent 不会获得这条路由的业务工具。" />
      <template v-if="agentDirect.enabled">
        <el-alert v-if="form.permission === 'readonly'" class="agent-direct-alert" type="warning" :closable="false" show-icon
          title="当前路由权限档为只读；即使列出写 operationId，运行时也不会暴露写工具。" />
        <div v-if="agentDirectToolOptions.length" class="agent-direct-catalog-summary">
          当前工具 {{ agentDirectToolOptions.length }} 个 · 只读 {{ agentDirectReadonlyCount }} 个 · 可授权写操作 {{ agentDirectWriteOptions.length }} 个
        </div>
        <el-form-item>
          <template #label>允许的写操作 <HelpTip title="本地 Agent 写操作白名单">
            <p>只有精确列入的写工具才会暴露给本地 Agent。候选项来自已选工具源的 <code>/tools</code> 编译结果，并且必须已被上方 scope 放行。</p>
            <p>可手动填写尚未拉取到的 operationId，但不允许 <code>*</code> 或其他通配符。</p>
            <p>“全选当前”保存的是此刻工具目录的精确 operationId 快照，不会自动授权未来新增写操作；只读工具仍按工具源 scope 与业务主体权限自动暴露。</p>
          </HelpTip></template>
          <div class="agent-direct-write-actions">
            <span>当前目录已选 {{ agentDirectSelectedCatalogWriteCount }} / {{ agentDirectWriteOptions.length }}</span>
            <el-button size="small" type="primary" plain :disabled="saving || !agentDirectWriteOptions.length || agentDirectAllCurrentWritesSelected"
              @click="selectAllCurrentAgentDirectWrites">全选当前写操作（{{ agentDirectWriteOptions.length }}）</el-button>
            <el-button size="small" :disabled="saving || !agentDirect.write_tools.length" @click="clearAgentDirectWrites">清空</el-button>
          </div>
          <el-select v-model="agentDirect.write_tools" multiple filterable allow-create default-first-option
            style="width: 100%" placeholder="选择写操作，或手填精确 operationId" @change="onAgentDirectNamesChange('write_tools')">
            <el-option v-for="tool in agentDirectWriteOptions" :key="tool.name" :value="tool.name" :label="tool.name">
              <div class="agent-tool-option">
                <code>{{ tool.name }}</code>
                <span class="agent-tool-option__meta">{{ tool.providers.join(' / ') }} · {{ tool.scope }}</span>
                <el-tag size="small" type="warning" effect="plain">写入</el-tag>
                <el-tag size="small" :type="agentToolRiskType(tool.risk)" effect="plain">{{ tool.risk }} 风险</el-tag>
                <el-tag v-if="tool.confirm_required || tool.risk === 'high'" size="small" type="danger" effect="plain">ACC 已需审批</el-tag>
              </div>
            </el-option>
          </el-select>
        </el-form-item>
        <el-form-item>
          <template #label>额外强制审批 <HelpTip title="额外强制审批">
            <p>默认完全继承工具 ACC 声明的风险和审批要求。只在路由希望比 ACC 更严格时，才把已允许的写 operationId 加入这个子集。</p>
            <p>这个列表只能从“允许的写操作”中选，不会放宽 ACC 原有治理。</p>
          </HelpTip></template>
          <el-select v-model="agentDirect.force_approval_tools" multiple filterable allow-create default-first-option
            style="width: 100%" placeholder="留空 = 完全继承 ACC 审批声明" @change="onAgentDirectNamesChange('force_approval_tools')">
            <el-option v-for="tool in agentDirectApprovalOptions" :key="tool.name" :value="tool.name" :label="tool.name">
              <div class="agent-tool-option">
                <code>{{ tool.name }}</code>
                <span v-if="tool.providers.length" class="agent-tool-option__meta">{{ tool.providers.join(' / ') }}<template v-if="tool.scope"> · {{ tool.scope }}</template></span>
                <span v-else class="agent-tool-option__meta">手动 operationId</span>
                <el-tag size="small" :type="agentToolRiskType(tool.risk)" effect="plain">{{ tool.risk }} 风险</el-tag>
              </div>
            </el-option>
          </el-select>
        </el-form-item>
      </template>
      </el-collapse-item></el-collapse>
      </template>
      <template v-if="tl.sources.length">
        <el-form-item label="单任务业务工具调用上限">
          <el-input-number v-model="tl.max_calls" :min="1" :max="50" />
        </el-form-item>
        <el-form-item>
          <template #label>高风险审批承接 <HelpTip title="高风险审批承接">
            <p>标 <code>risk.level=high</code> 或 <code>approval.required=true</code> 的工具调用不会立即执行，中枢先冻结调用快照并生成审批意图。</p>
            <p><b>业务侧 webhook（推荐生产）</b>：中枢把审批意图签名 POST 给业务系统，业务系统在自己的审批页/OA/IM 里决定谁审、几级审，然后回调 <code>/approvals/:id/decision</code>。</p>
            <p><b>控制台兜底</b>：不配置承接时，审批意图仍进入「审批意图」页，适合开发、demo 或运维兜底。</p>
          </HelpTip></template>
          <el-select v-model="ap.type" clearable style="width: 100%" placeholder="控制台兜底（不主动投递业务审批流）">
            <el-option value="business_webhook" label="业务侧 webhook（推荐生产）" />
          </el-select>
        </el-form-item>
        <el-form-item v-if="ap.type === 'business_webhook'">
          <template #label>审批意图接收地址 <span class="field-required">*</span> <HelpTip title="审批意图接收地址"><p>中枢会签名 POST <code>tool_approval_request</code>；业务审批完成后回调 <code>/approvals/&lt;id&gt;/decision</code>。</p></HelpTip></template>
          <el-input v-model="ap.url" placeholder="https://your-system.example.com/ai/approvals" class="mono" />
        </el-form-item>
      </template>
      <el-form-item>
        <template #label>主动发消息 <HelpTip title="主动发消息（大脑/执行器自己决定发给谁）">
          <p>给大脑一个内置的 <code>send_message</code> 动作：<b>它完成某件事后，自己当场决定把消息发给谁</b>——收件人由大脑指定、不在这里写死。这里只声明<b>准发哪些渠道</b>（出站凭证从渠道取），收件人是谁、发几次全是大脑自己定，<b>中枢不持有任何人↔身份映射</b>。</p>
          <p>和「送达·渠道直推」的区别：渠道直推是<b>任务结果由中枢统一送达</b>给触发时指定的人；这里是<b>大脑执行过程中自主发送</b>给它自己判断的人，可发多人、多次。两者可同时配。</p>
          <p>留空 = 不给大脑发消息能力。需所选渠道已配好出站凭证（corpid/secret/agentid）。</p>
        </HelpTip></template>
        <el-select v-model="tl.send_channels" multiple filterable clearable style="width: 100%" placeholder="留空 = 大脑不能主动发消息">
          <el-option value="*" label="*（所有启用渠道都可发）" />
          <el-option v-for="c in channels" :key="c.name" :value="c.name"
            :label="c.name + '（' + (c.kind === 'wecom' ? '企业微信' : c.kind) + '）'" :disabled="c.enabled === false" />
        </el-select>
      </el-form-item>
        </el-tab-pane>
        <el-tab-pane label="发布" name="publish">
      <el-form-item>
        <template #label>{{ routeFieldTitle('description', '说明') }} <HelpTip :title="routeFieldTitle('description', '说明')">
          <p>{{ routeFieldDesc('description', '给后台管理员看的补充备注。') }}</p>
        </HelpTip></template>
        <el-input v-model="form.description" />
      </el-form-item>
      <el-form-item v-if="editing">
        <template #label>{{ routeFieldTitle('enabled', '启用') }} <HelpTip :title="routeFieldTitle('enabled', '启用')">
          <p>{{ routeFieldDesc('enabled', '关闭后该路由不再接受触发。') }}</p>
        </HelpTip></template>
        <el-switch v-model="form.enabled" />
      </el-form-item>
        </el-tab-pane>
      </el-tabs>
    </el-form>
    <template #footer>
      <el-alert v-if="saveError" :title="saveError" type="error" :closable="false" show-icon style="margin-bottom:12px" />
      <span v-if="formGuard.dirty.value" class="muted" style="margin-right:12px">有未保存修改</span>
      <el-button v-if="returnToClient" :disabled="saving" @click="returnToClientDraft">返回接入方草稿</el-button>
      <el-button :disabled="saving" @click="closeForm">取消</el-button>
      <el-button v-if="s.can('routes:write')" type="primary" :loading="saving" @click="save">{{ returnToClient ? '保存并返回接入方' : '保存' }}</el-button>
    </template>
  </el-drawer>

  <!-- 调用代码（开放接入：业务后端 / 联调 / 本地智能体两个方向，复制即接入） -->
  <el-dialog v-model="codeOpen" :title="'调用代码 · ' + (codeRoute?.name || codeRoute?.route_key || '')" width="860px" class="code-dialog">
    <div class="code-context">
      <div class="code-context-main">
        <span class="code-context-label">接入方 <HelpTip title="调用凭证">
          <p>从「接入方」复制该接入方的完整 Token，在服务端设置环境变量 <code>BAILING_CLIENT_TOKEN</code>。送达 webhook 也使用同一 Token 验签。</p>
          <p>取值需要接入方管理权限。列表中的掩码不能代替 Token，请勿将密钥放进网页、代码仓库或 Agent 对话。</p>
        </HelpTip></span>
        <el-select v-model="codeClientId" class="code-context-select">
          <el-option v-for="c in eligibleClients" :key="c.app_id" :value="c.app_id" :label="c.name + '（' + c.app_id + '）'" />
        </el-select>
      </div>
      <div>
        <el-button link type="primary" @click="router.push('/clients')">前往接入方</el-button>
        <el-button link type="primary" @click="openDoc('/docs/sdk')">打开 SDK 文档</el-button>
      </div>
    </div>

    <div v-if="codeRoute" class="code-route-summary">
      <div>
        <span>场景</span>
        <b class="mono">{{ codeRoute.route_key }}</b>
        <em>{{ codeRoute.name || '未命名路由' }}</em>
      </div>
      <div>
        <span>调度目标</span>
        <b>{{ codeRoute.target }}</b>
        <em>{{ sessionLabel(codeRoute) }}</em>
      </div>
      <div>
        <span>接入方</span>
        <b class="mono">{{ codeClient?.app_id || '-' }}</b>
        <em>{{ eligibleClients.length }} 个接入方可调用</em>
      </div>
      <div>
        <span>触发状态</span>
        <b>{{ codeRoute.enabled ? '可触发' : '已停用' }}</b>
        <em>{{ codeCoverage?.text || '-' }}</em>
      </div>
    </div>

    <div v-if="codeRoute" class="code-route-tags">
      <el-tag v-for="tag in featureTags(codeRoute)" :key="tag.label" size="small" effect="plain" :type="tag.type">{{ tag.label }}</el-tag>
    </div>

    <div v-if="eligibleClients.length > 1 || codeRoute?.delivery?.type === 'channel'" class="code-notices">
      <div v-if="eligibleClients.length > 1" class="code-notice warning">
        <b>接入方需要确认</b>
        <span>本次示例使用 {{ codeClientId }}</span>
      </div>
      <div v-if="codeRoute?.delivery?.type === 'channel'" class="code-notice success">
        <b>渠道直推已开启</b>
        <span v-if="codeRoute.delivery.to_field">触发时 metadata 需要带 <code>{{ codeRoute.delivery.to_field }}</code>，任务完成后会经「{{ codeRoute.delivery.channel }}」自动推给该用户。</span>
        <span v-else>固定收件人：{{ codeRoute.delivery.to || '未配置' }}</span>
      </div>
    </div>
    <el-tabs v-model="codeTab" class="code-tabs">
      <el-tab-pane label="HTTP / cURL" name="curl">
        <section class="snippet-card">
          <div class="snippet-head">
            <div><b>HTTP 联调示例</b></div>
            <el-button type="primary" @click="copyText(curlCode)">复制代码</el-button>
          </div>
          <pre class="snippet-code">{{ curlCode }}</pre>
        </section>
      </el-tab-pane>
      <el-tab-pane label="Node.js" name="node">
        <section class="snippet-card">
          <div class="snippet-head">
            <div><b>Node.js 触发示例</b> <HelpTip title="Node.js 触发示例"><p>在业务事件中调用时可设置短超时，避免阻塞主流程。</p></HelpTip></div>
            <el-button type="primary" @click="copyText(nodeCode)">复制代码</el-button>
          </div>
          <pre class="snippet-code">{{ nodeCode }}</pre>
        </section>
      </el-tab-pane>
      <el-tab-pane label="Python" name="python">
        <section class="snippet-card">
          <div class="snippet-head">
            <div><b>Python 触发示例</b></div>
            <el-button type="primary" @click="copyText(pythonCode)">复制代码</el-button>
          </div>
          <pre class="snippet-code">{{ pythonCode }}</pre>
        </section>
      </el-tab-pane>
      <el-tab-pane label="PHP" name="php">
        <section class="snippet-card">
          <div class="snippet-head">
            <div><b>PHP 触发示例</b></div>
            <el-button type="primary" @click="copyText(phpCode)">复制代码</el-button>
          </div>
          <pre class="snippet-code">{{ phpCode }}</pre>
        </section>
      </el-tab-pane>
      <el-tab-pane label="Agent 触发" name="skill">
        <section class="snippet-card">
          <div class="snippet-head">
            <div><b>给 Agent 的触发说明</b> <HelpTip title="给 Agent 的触发说明"><p>复制的说明不含密钥。请在受信运行环境中配置 Token，不要在对话中提供密钥。</p></HelpTip></div>
            <el-button type="primary" @click="copyText(skillCode)">复制说明</el-button>
          </div>
          <pre class="snippet-code">{{ skillCode }}</pre>
        </section>
      </el-tab-pane>
      <el-tab-pane v-if="codeTargetIsExecutor" label="执行器接入" name="exec">
        <section class="snippet-card">
          <div class="snippet-head">
            <div><b>给 Agent 的执行器接入引导</b> <HelpTip title="给 Agent 的执行器接入引导"><p>到「执行器」页签发指定目标的令牌，在本机输入。执行器使用出站长轮询，无需公网 IP 或开放入站端口。完整流程见引导中的 Skill。</p></HelpTip></div>
            <el-button type="primary" @click="copyText(execCode)">复制引导</el-button>
          </div>
          <pre class="snippet-code tall">{{ execCode }}</pre>
        </section>
      </el-tab-pane>
    </el-tabs>
  </el-dialog>
</template>

<script setup lang="ts">
import ListLocationBar from '../components/ListLocationBar.vue';
import { useListLocation } from '../use-list-location';
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ElMessage } from 'element-plus/es/components/message/index';
import { ElMessageBox } from 'element-plus/es/components/message-box/index';
import { WarningFilled } from '@element-plus/icons-vue';
import { api } from '../request';
import { openDoc } from '../docs';
import { copyText } from '../util';
import HelpTip from '../components/HelpTip.vue';
import { useMe } from '../store';
import { LLM_PROVIDERS, detectProvider } from '../llm-catalog';
import KnowledgeRerankFields from '../components/KnowledgeRerankFields.vue';
import KnowledgeScopeFields from '../components/KnowledgeScopeFields.vue';
import KnowledgeRouteComparison from '../components/KnowledgeRouteComparison.vue';
import { answerPolicies, readAnswerPolicy, readScopes, savedKnowledgeRoute, serializeScopes, type AnswerPolicy } from '../knowledge-scopes';
import { checkRetrievalLimits, enabledRankers, readRerank, serializeRerank, type ModelChoice, type RetrievalMode } from '../knowledge-retrieval';
import { schemaDescription, schemaRequired, schemaTitle, useConfigSchema } from '../schema';
import { kernelOrigin } from '../runtime-path';
import { EXACT_OPERATION_ID_RE, includesAllCurrentOperationIds, mergeExactOperationIds } from '../agent-direct-selection';
import { buildRouteCallSnippets, canCallRoute } from '../route-call-snippets';
import { useUnsavedForm } from '../use-unsaved-form';
import { hasClientRouteDraft } from '../client-route-draft';

const s = useMe();
const router = useRouter();
const route = useRoute();
const returnToClient = computed(() => route.query.return_to === 'clients' && hasClientRouteDraft(`${s.me?.via}:${s.me?.username}`));
async function returnToClientDraft(): Promise<void> { await router.push({ path: '/clients', query: { resume: 'route-create' } }); }
const routeSchema = useConfigSchema('route');
const list = ref<any[]>([]);
const { keyword: listQuery, focus: listFocus, relatedFocus, rows: locatedRows, returnTo: listReturnTo, clear: clearListLocation } = useListLocation(list, { id: r => String(r.route_key), text: r => `${r.route_key} ${r.name || ""} ${r.target || ""}` });
const listLoading = ref(false), listError = ref('');
let listGeneration = 0;
const dependencyErrors = ref<string[]>([]), dependenciesLoading = ref(false);
const projectNames = ref<string[]>([]);
const clients = ref<any[]>([]);
const chatEntries = ref<any[]>([]); // 用于判断当前路由是否被聊天入口/渠道入站使用（这些入口自动续聊、不读会话策略）
const channels = ref<any[]>([]);
const open = ref(false);
const editing = ref(false);
const saving = ref(false);
const saveError = ref('');
const routeFormTab = ref<'basic' | 'audience' | 'knowledge' | 'delivery' | 'tools' | 'publish'>('basic');
const form = reactive({
  route_key: '', name: '', target: 'llm', project: '', profile: '', permission: 'full',
  session_policy: 'new', session_key_field: '', session_fixed_id: '',
  target_config: '', description: '', enabled: true,
});
const previewKey = ref('');
function canPreview(row: unknown): boolean {
  if (!s.can('routes:read') || !s.can('kb:read') || !s.hasModule('kb')) return false;
  const item = savedKnowledgeRoute(row);
  return !!item && (!item.rerank || (s.can('kb:write') && s.can('credentials:read')));
}
const canPreviewSaved = computed(() => editing.value && !listError.value
  && canPreview(list.value.find(row => row.route_key === form.route_key)));

function routeFieldTitle(field: string, fallback: string): string {
  return schemaTitle(routeSchema.schema.value, field, fallback);
}
function routeFieldDesc(field: string, fallback = ''): string {
  return schemaDescription(routeSchema.schema.value, field, fallback);
}
function routeFieldRequired(field: string): boolean {
  return schemaRequired(routeSchema.required.value, field);
}

function openDocs(page: 'routes' | 'tools' | 'knowledge' | 'api' | 'approvals' | 'operations' = 'routes'): void {
  const paths: Record<typeof page, string> = {
    routes: '/docs#routes',
    tools: '/docs/tools',
    knowledge: '/docs/knowledge',
    api: '/docs/api',
    approvals: '/docs/approvals',
    operations: '/docs/operations',
  };
  openDoc(paths[page]);
}

// ---- 结构化子表单：保存时装配回 JSON，编辑时从 JSON 拆出；未识别的键留在 *Rest 原样回写（不丢高级配置） ----
const llm = reactive({ credential: '', model: '', system_prompt: '' });
// 多模态输入：落 target_config.input.{image,audio,file}，主模型仍是编排大脑，素材理解按类型解耦。
const vis = reactive({ on: false, credential: '', model: '', mode: 'tool', max_calls: 6 });
let visRest: Record<string, unknown> = {};
const voice = reactive({ on: false, credential: '', model: '', protocol: 'transcriptions', mode: 'transcribe', max_bytes_mb: 12 });
let voiceRest: Record<string, unknown> = {};
const fileInput = reactive({ on: false, credential: '', model: '', mode: 'extract', max_bytes_mb: 20, max_chars: 24000 });
let fileRest: Record<string, unknown> = {};
const newKnowledge = () => ({
  kb_ids: [] as string[], top_k: 5, inject: 'chunk', min_score: 0.35, max_docs: 4, page_boost: false,
  retrieval: 'vector' as RetrievalMode, rerank: readRerank(), scopes: readScopes(),
  answer_policy: 'reference' as AnswerPolicy, show_citations: true,
});
const kn = reactive(newKnowledge());
let explicitRetrieval = false;
const dv = reactive({ type: '', url: '', channel: '', to_field: '', to: '' });
const rt = reactive({ max: 0, backoff_ms: 5000 });
interface ToolSourceForm {
  form_key: string;
  provider: string;
  allow: string[];
  subject_field: string;
  scopeOptions: Array<{ scope: string; names: string[] }>;
  toolOptions: ProviderToolOption[];
  scopesLoading: boolean;
  rest: Record<string, unknown>;
}
interface ProviderToolOption {
  name: string;
  scope: string;
  readonly: boolean;
  risk: string;
  confirm_required: boolean;
  provider: string;
}
interface AgentDirectToolOption extends Omit<ProviderToolOption, 'provider'> {
  providers: string[];
  allowed: boolean;
}
let toolSourceSeq = 0;
const scopeRequests = new WeakMap<ToolSourceForm, number>();
function newToolSource(over: Partial<ToolSourceForm> = {}): ToolSourceForm {
  return { form_key: `tool-source-${++toolSourceSeq}`, provider: '', allow: [], subject_field: '', scopeOptions: [], toolOptions: [], scopesLoading: false, rest: {}, ...over };
}
const tl = reactive({ sources: [] as ToolSourceForm[], max_calls: 5, send_channels: [] as string[] });
const agentDirect = reactive({ configured: false, enabled: false, write_tools: [] as string[], force_approval_tools: [] as string[] });
const ap = reactive({ type: '', url: '' });
const au = reactive({
  enabled: false, auto: false, anonymous: false, priority: 0,
  keywords: [] as string[], clients: [] as string[], channels: [] as string[],
  tenants: [] as string[], roles: [] as string[], principals: [] as string[], audiences: [] as string[],
});
const mem = reactive({ recent_messages: 12, recent_budget_chars: 3500, summary_enabled: false, summary_trigger_chars: 4000, summary_keep_recent: 6, summary_model: '' });
const agentClient = reactive({ configured: false, inherited: false, enabled: false, instructions: '', active_tool_limit: 8 });
const budget = reactive<{ enabled: boolean; window: 'hour' | 'day' | 'month'; hard_cost_usd?: number; hard_tokens?: number }>({ enabled: false, window: 'day', hard_cost_usd: undefined, hard_tokens: undefined });
let llmRest: Record<string, unknown> = {}, inputRest: Record<string, unknown> = {}, knRest: Record<string, unknown> = {}, dvRest: Record<string, unknown> = {}, rtRest: Record<string, unknown> = {}, tlRest: Record<string, unknown> = {}, agentDirectRest: Record<string, unknown> = {}, builtinRest: Record<string, unknown> = {}, sendRest: Record<string, unknown> = {}, apRest: Record<string, unknown> = {}, audienceRest: Record<string, unknown> = {}, memRest: Record<string, unknown> = {}, agentClientRest: Record<string, unknown> = {}, budgetRest: Record<string, unknown> = {};
const formGuard = useUnsavedForm({ active: () => open.value, saving: () => saving.value, name: '路由配置', retainedDraft: () => returnToClient.value,
  snapshot: () => ({ form, llm, vis, voice, fileInput, kn, dv, rt, agentDirect, ap, au, mem, agentClient, budget,
    // Catalog requests and loading flags are presentation state, not edits.
    tools: { max_calls: tl.max_calls, send_channels: tl.send_channels,
      sources: tl.sources.map(({ provider, allow, subject_field, rest }) => ({ provider, allow, subject_field, rest })) } }),
});
async function closeForm(): Promise<void> { if (await formGuard.confirmLeave()) open.value = false; }

// 会话策略只对 /run API 触发生效；聊天入口与渠道入站走自己的 scope 自动续聊、不读此项。
// 算出当前编辑路由被哪些入口/渠道使用，据此提示用户「本项在这条路由下到底有没有用」。
const sessionPolicyBindings = computed(() => {
  const rk = form.route_key;
  if (!rk) return { inert: false, label: '' };
  const entries = chatEntries.value.filter((e) => e.route_key === rk).map((e) => `聊天入口「${e.name || e.entry_key}」`);
  const chans = channels.value.filter((c) => c.route_key === rk).map((c) => `${c.kind === 'wecom' ? '企微渠道' : '渠道'}「${c.name}」`);
  const all = [...entries, ...chans];
  return { inert: all.length > 0, label: all.join('、') };
});

function splitKnown(obj: unknown, keys: string[]): [Record<string, unknown>, Record<string, unknown>] {
  const known: Record<string, unknown> = {}, rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries((obj ?? {}) as Record<string, unknown>)) (keys.includes(k) ? known : rest)[k] = v;
  return [known, rest];
}
function stringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item)).filter(Boolean);
  if (typeof value === 'string' && value) return value.split(',').map((item) => item.trim()).filter(Boolean);
  return [];
}

// ---- 关联注册表的下拉数据（无权限时静默退化为手输——下拉都带 allow-create） ----
const allCredentials = ref<ModelChoice[]>([]);
const credOptions = computed(() => allCredentials.value.filter(c => c.kind !== 'embedding' && c.kind !== 'rerank'));
const rankers = computed(() => enabledRankers(allCredentials.value));
const kbOptions = ref<Array<{ kb_id: string; name?: string }>>([]);
const providerOptions = ref<Array<{ name: string; description?: string; enabled: boolean }>>([]);
const notifyTargetsRaw = ref<Array<{ name: string; description?: string }>>([]);

const curCred = computed(() => credOptions.value.find((c) => c.name === llm.credential));
const curCredDefaultModel = computed(() => curCred.value?.default_model ?? '');
// 选了凭证 → 按其 base_url 反查平台，给「模型」下拉常用建议；聚合平台标记可手填。
const curCredProviderId = computed(() => detectProvider(curCred.value?.base_url ?? ''));
const routeModelGroups = computed(() => {
  const p = LLM_PROVIDERS.find((x) => x.id === curCredProviderId.value);
  if (!p) return [] as Array<{ label: string; tag?: string; models: string[] }>;
  const g: Array<{ label: string; tag?: string; models: string[] }> = [];
  if (p.chat?.length) g.push({ label: '文本对话 / 推理', models: p.chat });
  if (p.vision?.length) g.push({ label: '视觉理解 / 图片输入', tag: '图片', models: p.vision });
  if (p.file?.length) g.push({ label: '文件 / 长文档理解', tag: '文件', models: p.file });
  return g;
});
// 视觉模型下拉：按 vis.credential 反查平台，识图组优先（缺省 = 复用 brain 凭证，按 brain 凭证平台给建议）
const visCred = computed(() => credOptions.value.find((c) => c.name === (vis.credential || llm.credential)));
const visCredDefaultModel = computed(() => visCred.value?.default_model ?? '');
const visCredProviderId = computed(() => detectProvider(visCred.value?.base_url ?? ''));
const visCredProviderFree = computed(() => LLM_PROVIDERS.find((p) => p.id === visCredProviderId.value)?.freeModel ?? false);
const visionModelGroups = computed(() => {
  const p = LLM_PROVIDERS.find((x) => x.id === visCredProviderId.value);
  if (!p) return [] as Array<{ label: string; tag?: string; models: string[] }>;
  const g: Array<{ label: string; tag?: string; models: string[] }> = [];
  if (p.vision?.length) g.push({ label: '视觉理解 / 图片输入', tag: '图片', models: p.vision });
  if (p.chat?.length) g.push({ label: '文本对话 / 推理', models: p.chat });
  return g;
});
// 语音模型下拉：按 voice.credential 反查平台，语音组优先；缺省复用主模型凭证。
const voiceCred = computed(() => credOptions.value.find((c) => c.name === (voice.credential || llm.credential)));
const voiceCredDefaultModel = computed(() => voiceCred.value?.default_model ?? '');
const voiceCredProviderId = computed(() => detectProvider(voiceCred.value?.base_url ?? ''));
const voiceCredProviderFree = computed(() => LLM_PROVIDERS.find((p) => p.id === voiceCredProviderId.value)?.freeModel ?? false);
const voiceModelGroups = computed(() => {
  const p = LLM_PROVIDERS.find((x) => x.id === voiceCredProviderId.value);
  if (!p) return [] as Array<{ label: string; tag?: string; models: string[] }>;
  const g: Array<{ label: string; tag?: string; models: string[] }> = [];
  if (p.audio?.length) g.push({ label: '语音转写 / 音频理解', tag: '语音', models: p.audio });
  if (p.chat?.length) g.push({ label: '文本对话 / 推理', models: p.chat });
  return g;
});
const fileCred = computed(() => credOptions.value.find((c) => c.name === (fileInput.credential || llm.credential)));
const fileCredDefaultModel = computed(() => fileCred.value?.default_model ?? '');
const fileCredProviderId = computed(() => detectProvider(fileCred.value?.base_url ?? ''));
const fileCredProviderFree = computed(() => LLM_PROVIDERS.find((p) => p.id === fileCredProviderId.value)?.freeModel ?? false);
const fileModelGroups = computed(() => {
  const p = LLM_PROVIDERS.find((x) => x.id === fileCredProviderId.value);
  if (!p) return [] as Array<{ label: string; tag?: string; models: string[] }>;
  const g: Array<{ label: string; tag?: string; models: string[] }> = [];
  if (p.file?.length) g.push({ label: '文件 / 长文档理解', tag: '文件', models: p.file });
  if (p.chat?.length) g.push({ label: '文本对话 / 推理', models: p.chat });
  return g;
});
// 角色档下拉：按「当前路由选的 target」收窄——只列服务该 target 的在线执行器自报的 profiles，并带上来源（谁报的），
// 而不是把所有执行器的档堆成一锅。再并上本 target 已配置过的值 + readonly 兜底；allow-create 仍可手填：
// 执行器那边定义好同名档即可生效，控制台「可执行性」会预警还没覆盖的）。
const profileOptions = computed(() => {
  const tgt = form.target;
  const serving = execs.value.filter((e) => e.online && Array.isArray(e.targets) && e.targets.includes(tgt));
  const by = new Map<string, string[]>(); // profile 名 -> 上报它的执行器（id·runtime）
  for (const e of serving) {
    const who = e.capabilities?.runtime ? `${e.executor_id}·${e.capabilities.runtime}` : e.executor_id;
    for (const p of (e.capabilities?.profiles ?? [])) { if (!by.has(p)) by.set(p, []); by.get(p)!.push(who); }
  }
  const historical = list.value.filter((r) => r.target === tgt).map((r) => String(r.profile || '')).filter(Boolean);
  const names = new Set<string>(['readonly', ...historical, ...by.keys()]);
  return Array.from(names).map((name) => ({ name, by: by.get(name) ?? [] }));
});
const notifyChannels = computed(() => notifyTargetsRaw.value.map((t) => {
  const ch = t.name.replace(/-notify$/, '');
  return { value: ch, label: `${ch}（执行器 ${t.name} 承接${t.description ? '：' + t.description : ''}）` };
}));

async function loadScopes(source: ToolSourceForm): Promise<void> {
  const provider = source.provider;
  const request = (scopeRequests.get(source) ?? 0) + 1;
  scopeRequests.set(source, request);
  const current = () => scopeRequests.get(source) === request && source.provider === provider && tl.sources.includes(source);
  source.scopesLoading = true; source.scopeOptions = []; source.toolOptions = [];
  try {
    const d = await api<{ tools: Array<{ name: string; scope: string; readonly: boolean; risk: string; confirm_required: boolean }> }>('/admin/api/tool-providers/' + encodeURIComponent(provider) + '/tools');
    if (!current()) return;
    const m = new Map<string, string[]>();
    for (const t of d.tools) {
      if (!m.has(t.scope)) m.set(t.scope, []);
      m.get(t.scope)!.push(t.name);
    }
    source.scopeOptions = Array.from(m, ([scope, names]) => ({ scope, names }));
    source.toolOptions = d.tools.map((tool) => ({
      name: tool.name,
      scope: tool.scope,
      readonly: tool.readonly === true,
      risk: String(tool.risk || 'unknown'),
      confirm_required: tool.confirm_required === true,
      provider,
    }));
  } catch { /* 无权限/源异常 → 手输 scope（allow-create） */ }
  finally { if (current()) source.scopesLoading = false; }
}
function onProviderChange(source: ToolSourceForm): void {
  scopeRequests.set(source, (scopeRequests.get(source) ?? 0) + 1);
  source.scopesLoading = false; source.scopeOptions = []; source.toolOptions = [];
  source.allow = [];
  if (source.provider) void loadScopes(source);
}
function addToolSource(): void { tl.sources.push(newToolSource()); }
function removeToolSource(index: number): void { tl.sources.splice(index, 1); }

const agentDirectToolOptions = computed<AgentDirectToolOption[]>(() => {
  const merged = new Map<string, AgentDirectToolOption>();
  for (const source of tl.sources) {
    for (const tool of source.toolOptions) {
      const allowed = source.allow.includes('*') || source.allow.includes(tool.scope);
      const current = merged.get(tool.name);
      if (current) {
        if (!current.providers.includes(tool.provider)) current.providers.push(tool.provider);
        current.allowed ||= allowed;
        current.readonly &&= tool.readonly;
        current.confirm_required ||= tool.confirm_required;
        if (['unknown', 'low', 'medium', 'high'].indexOf(tool.risk) > ['unknown', 'low', 'medium', 'high'].indexOf(current.risk)) current.risk = tool.risk;
        continue;
      }
      merged.set(tool.name, { ...tool, providers: [tool.provider], allowed });
    }
  }
  return Array.from(merged.values()).sort((a, b) => a.name.localeCompare(b.name));
});
const agentDirectWriteOptions = computed(() => agentDirectToolOptions.value.filter((tool) => !tool.readonly && tool.allowed));
const agentDirectReadonlyCount = computed(() => agentDirectToolOptions.value.filter((tool) => tool.readonly && tool.allowed).length);
const agentDirectCurrentWriteNames = computed(() => agentDirectWriteOptions.value.map((tool) => tool.name));
const agentDirectSelectedCatalogWriteCount = computed(() => {
  const selected = new Set(agentDirect.write_tools);
  return agentDirectCurrentWriteNames.value.filter((name) => selected.has(name)).length;
});
const agentDirectAllCurrentWritesSelected = computed(() => (
  includesAllCurrentOperationIds(agentDirect.write_tools, agentDirectCurrentWriteNames.value)
));
const agentDirectApprovalOptions = computed<AgentDirectToolOption[]>(() => {
  const catalog = new Map(agentDirectToolOptions.value.map((tool) => [tool.name, tool]));
  return agentDirect.write_tools.map((name) => catalog.get(name) ?? {
    name,
    scope: '',
    readonly: false,
    risk: 'unknown',
    confirm_required: false,
    providers: [],
    allowed: false,
  });
});

type AgentDirectListField = 'write_tools' | 'force_approval_tools';
function onAgentDirectNamesChange(field: AgentDirectListField): void {
  agentDirect.configured = true;
  const values = agentDirect[field].map((value) => String(value).trim()).filter(Boolean);
  const invalid = values.filter((value) => !EXACT_OPERATION_ID_RE.test(value));
  if (invalid.length) {
    agentDirect[field] = [...new Set(values.filter((value) => EXACT_OPERATION_ID_RE.test(value)))];
    ElMessage.warning(invalid.includes('*') ? '本地 Agent 工具不允许 *，请选择或填写精确 operationId' : 'operationId 只允许字母、数字和下划线，且以字母或下划线开头');
  } else {
    agentDirect[field] = [...new Set(values)];
  }
  if (field === 'write_tools') {
    const writes = new Set(agentDirect.write_tools);
    const removed = agentDirect.force_approval_tools.filter((name) => !writes.has(name));
    if (removed.length) {
      agentDirect.force_approval_tools = agentDirect.force_approval_tools.filter((name) => writes.has(name));
      ElMessage.info('已同步移除不再允许写入的强制审批项');
    }
  } else {
    const writes = new Set(agentDirect.write_tools);
    const outside = agentDirect.force_approval_tools.filter((name) => !writes.has(name));
    if (outside.length) {
      agentDirect.force_approval_tools = agentDirect.force_approval_tools.filter((name) => writes.has(name));
      ElMessage.warning('额外强制审批只能选已允许的写 operationId');
    }
  }
}
async function selectAllCurrentAgentDirectWrites(): Promise<void> {
  const current = agentDirectCurrentWriteNames.value;
  if (!current.length || agentDirectAllCurrentWritesSelected.value) return;
  try {
    await ElMessageBox.confirm(
      `将把当前工具目录中的 ${current.length} 个写 operationId 精确加入本地 Agent 白名单。未来新增写操作不会自动获得授权，ACC 风险、主体与审批治理仍然生效。`,
      '全选当前写操作',
      { type: 'warning', confirmButtonText: '确认全选', cancelButtonText: '取消' },
    );
  } catch {
    return;
  }
  agentDirect.configured = true;
  agentDirect.write_tools = mergeExactOperationIds(agentDirect.write_tools, current);
  ElMessage.success(`已选择当前 ${current.length} 个写操作，保存路由后生效`);
}
function clearAgentDirectWrites(): void {
  if (!agentDirect.write_tools.length) return;
  agentDirect.configured = true;
  agentDirect.write_tools = [];
  agentDirect.force_approval_tools = [];
  ElMessage.info('已清空写操作授权及其额外强制审批项，保存路由后生效');
}
function agentToolRiskType(risk: string): 'success' | 'warning' | 'danger' | 'info' {
  if (risk === 'high') return 'danger';
  if (risk === 'medium') return 'warning';
  if (risk === 'low') return 'success';
  return 'info';
}
function validateAgentDirectNames(field: AgentDirectListField, label: string): string[] {
  const names = agentDirect[field].map((value) => String(value).trim()).filter(Boolean);
  if (names.some((name) => !EXACT_OPERATION_ID_RE.test(name))) throw new Error(`${label}只允许精确 operationId，不允许 * 或其他通配符`);
  return [...new Set(names)];
}

// 调度目标插座：下拉来自注册表（无权限时退化为唯一内置目标）
const targetOptions = ref<Array<{ name: string; kind: string; needs_project: boolean; enabled: boolean; description?: string }>>([
  { name: 'llm', kind: 'inhub', needs_project: false, enabled: true },
]);
const curTargetNeedsProject = computed(() => targetOptions.value.find((t) => t.name === form.target)?.needs_project ?? false);

// 执行器池（用于「可执行性」覆盖度判定）：route → target → 服务该 target 的在线执行器，且其自报 profiles 是否覆盖本路由的 profile。
const execs = ref<Array<{ executor_id: string; online: boolean; targets: string[]; capabilities: { profiles?: string[]; runtime?: string } | null }>>([]);
// 执行行为提示 → 表格徽标（枚举保持不变，不表示工具授权）
function permTag(p?: string): { label: string; type: 'info' | 'success' | 'warning' | 'danger' } {
  if (p === 'readonly') return { label: '行为提示：只读', type: 'info' };
  if (p === 'readwrite') return { label: '行为提示：常规读写', type: 'info' };
  return { label: '行为提示：不附加限制', type: 'info' }; // full / 空
}
type RouteFeatureTag = { label: string; type: 'primary' | 'success' | 'warning' | 'danger' | 'info' };
function sessionLabel(row: any): string {
  if (row.session_policy === 'per_key') return `按 ${row.session_key_field || 'metadata 字段'} 续聊`;
  if (row.session_policy === 'fixed') return '固定会话';
  if (row.session_policy === 'passthrough') return `业务自管会话${row.session_key_field ? ' · ' + row.session_key_field : ''}`;
  return '每次新会话';
}
function knowledgeLabel(row: any): string {
  const ids = row.knowledge?.kb_ids || (row.knowledge?.kb_id ? [row.knowledge.kb_id] : []);
  if (!ids.length) return '';
  const label = ids.length === 1 ? `知识 ${ids[0]}` : `知识 ${ids.length} 库`;
  const count = readRerank(row.knowledge.rerank).candidates;
  const scopeCount = Array.isArray(row.knowledge.scopes) ? row.knowledge.scopes.length : 0;
  return label + (scopeCount ? ' · ' + scopeCount + ' 组' : '') + (row.knowledge.retrieval === 'hybrid' ? ' · 混合' : '') + (count ? ' · 重排前 ' + count + ' 段' : '')
    + ' · ' + answerPolicies[readAnswerPolicy(row.knowledge.answer_policy)];
}
function deliveryLabel(row: any): string {
  if (!row.delivery?.type) return '';
  if (row.delivery.type === 'channel') return `送达:${row.delivery.channel || '渠道'}`;
  return `送达:${row.delivery.type}`;
}
function featureTags(row: any): RouteFeatureTag[] {
  const tags: RouteFeatureTag[] = [];
  const kb = knowledgeLabel(row);
  if (kb) tags.push({ label: kb, type: 'success' });
  const toolSources = Array.isArray(row.tools?.sources) ? row.tools.sources.filter((source: any) => source?.provider) : [];
  if (toolSources.length === 1) tags.push({ label: `工具:${toolSources[0].provider}`, type: 'success' });
  else if (toolSources.length > 1) tags.push({ label: `工具:${toolSources.length}源`, type: 'success' });
  if (row.tools?.builtin?.send_message?.channels?.length) tags.push({ label: '主动发消息', type: 'warning' });
  const delivery = deliveryLabel(row);
  if (delivery) tags.push({ label: delivery, type: 'warning' });
  const input = row.target_config?.input || {};
  if (input.image?.mode) tags.push({ label: input.image.mode === 'inline' ? '图片直送' : input.image.mode === 'prepass' ? '前置识图' : '见图工具', type: 'info' });
  if (input.audio?.mode) tags.push({ label: input.audio.mode === 'inline' ? '语音直送' : '语音转写', type: 'info' });
  if (input.file?.mode) tags.push({ label: input.file.mode === 'inline' ? '文件直送' : input.file.mode === 'summarize' ? '文件摘要' : '文件抽取', type: 'info' });
  if (row.tools?.approval?.type) tags.push({ label: '高危审批', type: 'danger' });
  if (row.budget?.enabled !== false && (row.budget?.hard_cost_usd || row.budget?.hard_tokens)) tags.push({ label: '预算闸', type: 'danger' });
  if (row.audience?.auto || row.audience?.keywords?.length) tags.push({ label: '自动分诊', type: 'warning' });
  else if (row.audience) tags.push({ label: '受众闸', type: 'warning' });
  if (row.memory?.summary_enabled) tags.push({ label: '摘要记忆', type: 'info' });
  if (row.agent_client?.enabled === true || (!row.agent_client && row.tools?.agent_direct?.enabled === true)) tags.push({ label: '本地 Agent', type: 'primary' });
  return tags.length ? tags : [{ label: '基础路由', type: 'info' }];
}
// 可执行性：只看「有没有在线执行器认领这个 target」（权限是提示词、不再依赖执行器能力上报）。inhub 目标在中枢内跑、恒可执行。
function coverage(row: any): { text: string; tagType: 'success' | 'danger' | 'warning' | 'info'; hint: string } {
  const def = targetOptions.value.find((t) => t.name === row.target);
  if (def && def.kind === 'inhub') return { text: '中枢内', tagType: 'info', hint: 'inhub 目标在中枢进程内执行，无需执行器' };
  const online = execs.value.filter((e) => e.online && Array.isArray(e.targets) && e.targets.includes(row.target));
  if (!online.length) return { text: '⚠ 无在线执行器', tagType: 'danger', hint: `没有在线执行器认领调度目标「${row.target}」，触发后任务会一直排队。去「执行器」页确认。` };
  return { text: `✓ ${online.length} 在线`, tagType: 'success', hint: `${online.length} 个在线执行器在认领调度目标「${row.target}」` };
}

async function load(): Promise<void> {
  const generation = ++listGeneration;
  listLoading.value = true;
  try {
    const rows = await api<any[]>('/admin/api/routes');
    if (generation === listGeneration) { list.value = rows; listError.value = ''; }
  } catch { if (generation === listGeneration) listError.value = list.value.length ? '路由列表刷新失败，当前保留旧快照。' : '路由列表读取失败，请重试。'; }
  finally { if (generation === listGeneration) listLoading.value = false; }
}
function resetSubForms(): void {
  Object.assign(llm, { credential: '', model: '', system_prompt: '' });
  Object.assign(vis, { on: false, credential: '', model: '', mode: 'tool', max_calls: 6 }); visRest = {};
  Object.assign(voice, { on: false, credential: '', model: '', protocol: 'transcriptions', mode: 'transcribe', max_bytes_mb: 12 }); voiceRest = {};
  Object.assign(fileInput, { on: false, credential: '', model: '', mode: 'extract', max_bytes_mb: 20, max_chars: 24000 }); fileRest = {};
  Object.assign(kn, newKnowledge());
  explicitRetrieval = false;
  Object.assign(dv, { type: '', url: '', channel: '', to_field: '', to: '' });
  Object.assign(rt, { max: 0, backoff_ms: 5000 });
  Object.assign(tl, { sources: [], max_calls: 5, send_channels: [] });
  Object.assign(agentDirect, { configured: false, enabled: false, write_tools: [], force_approval_tools: [] });
  Object.assign(ap, { type: '', url: '' }); builtinRest = {}; sendRest = {}; apRest = {};
  Object.assign(au, { enabled: false, auto: false, anonymous: false, priority: 0, keywords: [], clients: [], channels: [], tenants: [], roles: [], principals: [], audiences: [] });
  Object.assign(mem, { recent_messages: 12, recent_budget_chars: 3500, summary_enabled: false, summary_trigger_chars: 4000, summary_keep_recent: 6, summary_model: '' });
  Object.assign(agentClient, { configured: false, inherited: false, enabled: false, instructions: '', active_tool_limit: 8 });
  Object.assign(budget, { enabled: false, window: 'day', hard_cost_usd: undefined, hard_tokens: undefined });
  llmRest = {}; inputRest = {}; knRest = {}; dvRest = {}; rtRest = {}; tlRest = {}; agentDirectRest = {}; audienceRest = {}; memRest = {}; agentClientRest = {}; budgetRest = {};
}
function openCreate(): void {
  if (!s.can('routes:write') || saving.value || open.value) return;
  editing.value = false;
  routeFormTab.value = 'basic';
  Object.assign(form, { route_key: '', name: '', target: 'llm', project: '', profile: '', permission: 'full', session_policy: 'new', session_key_field: '', session_fixed_id: '', target_config: '', description: '', enabled: true });
  resetSubForms();
  saveError.value = ''; formGuard.begin();
  open.value = true;
}
function openEdit(row: any): void {
  if (!s.can('routes:write') || saving.value || open.value || listError.value) return;
  editing.value = true;
  routeFormTab.value = 'basic';
  const j = (o: unknown): string => (o && Object.keys(o as object).length ? JSON.stringify(o) : '');
  resetSubForms();
  Object.assign(form, {
    route_key: row.route_key ?? '', name: row.name ?? '', target: row.target, project: row.project || '',
    profile: row.profile || '', permission: row.permission || 'full', session_policy: row.session_policy,
    session_key_field: row.session_key_field || '', session_fixed_id: row.session_fixed_id || '',
    target_config: '', description: row.description || '', enabled: !!row.enabled,
  });
  // 把已存 JSON 拆回结构化控件；不认识的键留在 *Rest，保存时原样合回
  if (row.target === 'llm') {
    const [c, r] = splitKnown(row.target_config, ['credential', 'model', 'system_prompt', 'input']);
    Object.assign(llm, { credential: String(c['credential'] ?? ''), model: String(c['model'] ?? ''), system_prompt: String(c['system_prompt'] ?? '') });
    llmRest = r;
    const [inputKnown, inputUnknown] = splitKnown(c['input'], ['image', 'audio', 'file']);
    inputRest = inputUnknown;
    const vraw = inputKnown['image'];
    if (vraw && typeof vraw === 'object') {
      const [vv, vr] = splitKnown(vraw, ['credential', 'model', 'mode', 'max_calls']);
      const mode = String(vv['mode'] ?? 'tool');
      Object.assign(vis, {
        on: true, credential: String(vv['credential'] ?? ''), model: String(vv['model'] ?? ''),
        mode: ['tool', 'prepass', 'inline', 'off'].includes(mode) ? mode : 'tool', max_calls: Number(vv['max_calls'] ?? 6),
      });
      visRest = vr;
    }
    const araw = inputKnown['audio'];
    if (araw && typeof araw === 'object') {
      const [aa, ar] = splitKnown(araw, ['credential', 'model', 'protocol', 'mode', 'max_bytes', 'max_seconds']);
      const mode = String(aa['mode'] ?? 'transcribe');
      const protocol = String(aa['protocol'] ?? 'transcriptions');
      const maxBytes = Number(aa['max_bytes'] ?? 12 * 1024 * 1024);
      Object.assign(voice, {
        on: true,
        credential: String(aa['credential'] ?? ''),
        model: String(aa['model'] ?? ''),
        protocol: ['transcriptions', 'chat_input_audio'].includes(protocol) ? protocol : 'transcriptions',
        mode: ['transcribe', 'inline', 'off'].includes(mode) ? mode : 'transcribe',
        max_bytes_mb: Math.max(1, Math.round(maxBytes / 1024 / 1024)),
      });
      voiceRest = ar;
    }
    const fraw = inputKnown['file'];
    if (fraw && typeof fraw === 'object') {
      const [ff, fr] = splitKnown(fraw, ['credential', 'model', 'mode', 'max_bytes', 'max_chars']);
      const mode = String(ff['mode'] ?? 'extract');
      const maxBytes = Number(ff['max_bytes'] ?? 20 * 1024 * 1024);
      Object.assign(fileInput, {
        on: true,
        credential: String(ff['credential'] ?? ''),
        model: String(ff['model'] ?? ''),
        mode: ['extract', 'summarize', 'inline', 'off'].includes(mode) ? mode : 'extract',
        max_bytes_mb: Math.max(1, Math.round(maxBytes / 1024 / 1024)),
        max_chars: Number(ff['max_chars'] ?? 24000),
      });
      fileRest = fr;
    }
  } else form.target_config = j(row.target_config);
  const [k, kr] = splitKnown(row.knowledge, ['kb_id', 'kb_ids', 'top_k', 'inject', 'min_score', 'max_docs', 'page_boost', 'retrieval', 'rerank', 'scopes', 'answer_policy', 'show_citations']);
  Object.assign(kn, {
    scopes: readScopes(k.scopes),
    answer_policy: readAnswerPolicy(k.answer_policy), show_citations: k.show_citations !== false,
    kb_ids: Array.isArray(k.kb_ids) ? k.kb_ids.slice() : (k.kb_id ? [String(k.kb_id)] : []),
    top_k: Number(k.top_k ?? 5), inject: k.inject === 'doc' ? 'doc' : 'chunk', min_score: Number(k.min_score ?? 0.35),
    max_docs: Number(k.max_docs ?? 4), page_boost: k.page_boost === true,
    retrieval: k.retrieval === 'hybrid' ? 'hybrid' : 'vector',
    rerank: readRerank(k.retrieval === undefined || k.retrieval === 'vector' || k.retrieval === 'hybrid' ? k.rerank : undefined),
  });
  explicitRetrieval = k.retrieval !== undefined;
  knRest = kr;
  const [d, dr] = splitKnown(row.delivery, ['type', 'url', 'channel', 'to_field', 'to']);
  Object.assign(dv, { type: String(d['type'] ?? ''), url: String(d['url'] ?? ''), channel: String(d['channel'] ?? ''), to_field: String(d['to_field'] ?? ''), to: String(d['to'] ?? '') }); dvRest = dr;
  const [t, tr] = splitKnown(row.retry, ['max', 'backoff_ms']);
  Object.assign(rt, { max: Number(t['max'] ?? 0), backoff_ms: Number(t['backoff_ms'] ?? 5000) }); rtRest = tr;
  const [w, wr] = splitKnown(row.tools, ['sources', 'max_calls', 'builtin', 'approval', 'agent_direct']);
  tlRest = wr;
  tl.max_calls = Number(w['max_calls'] ?? 5);
  const [aud, audRest] = splitKnown(row.audience, ['enabled', 'auto', 'anonymous', 'priority', 'keywords', 'clients', 'channels', 'tenants', 'roles', 'principals', 'audiences']);
  Object.assign(au, {
    enabled: row.audience ? aud['enabled'] !== false : false,
    auto: aud['auto'] === true,
    anonymous: aud['anonymous'] === true,
    priority: Number(aud['priority'] ?? 0),
    keywords: stringArray(aud['keywords']),
    clients: stringArray(aud['clients']),
    channels: stringArray(aud['channels']),
    tenants: stringArray(aud['tenants']),
    roles: stringArray(aud['roles']),
    principals: stringArray(aud['principals']),
    audiences: stringArray(aud['audiences']),
  });
  audienceRest = audRest;
  if (Array.isArray(w['sources'])) {
    tl.sources = w['sources'].flatMap((raw) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
      const [src, rest] = splitKnown(raw, ['provider', 'allow', 'subject_field']);
      return [newToolSource({
        provider: String(src['provider'] ?? ''),
        allow: Array.isArray(src['allow']) ? (src['allow'] as string[]).slice() : [],
        subject_field: String(src['subject_field'] ?? ''),
        rest,
      })];
    });
  }
  const directRaw = w['agent_direct'];
  if (directRaw && typeof directRaw === 'object' && !Array.isArray(directRaw)) {
    const [direct, directRest] = splitKnown(directRaw, ['enabled', 'write_tools', 'force_approval_tools', 'unattended_write_tools']);
    const writeTools = stringArray(direct['write_tools']);
    const forceApprovalTools = Object.prototype.hasOwnProperty.call(direct, 'force_approval_tools')
      ? stringArray(direct['force_approval_tools'])
      : Object.prototype.hasOwnProperty.call(direct, 'unattended_write_tools')
        ? writeTools.filter((name) => !new Set(stringArray(direct['unattended_write_tools'])).has(name))
        : [];
    Object.assign(agentDirect, {
      configured: true,
      enabled: direct['enabled'] === true,
      write_tools: writeTools,
      force_approval_tools: forceApprovalTools,
    });
    agentDirectRest = directRest;
  } else if (directRaw !== undefined) {
    // 旧数据若不是对象，不能结构化编辑，但仍按原值 round-trip，不静默丢失。
    tlRest = { ...tlRest, agent_direct: directRaw };
  }
  if (w['builtin'] && typeof w['builtin'] === 'object') {
    const [bi, br] = splitKnown(w['builtin'], ['send_message']);
    builtinRest = br;
    if (bi['send_message'] && typeof bi['send_message'] === 'object') {
      const [sm, sr] = splitKnown(bi['send_message'], ['channels']);
      Object.assign(tl, { send_channels: Array.isArray(sm['channels']) ? (sm['channels'] as string[]).slice() : [] });
      sendRest = sr;
    }
  }
  if (w['approval'] && typeof w['approval'] === 'object') {
    const [aa, ar] = splitKnown(w['approval'], ['type', 'url']);
    Object.assign(ap, { type: String(aa['type'] ?? ''), url: String(aa['url'] ?? '') });
    apRest = ar;
  }
  // 记忆层：未在 UI 暴露的高级键(per_message_chars/summary_max_chars)留在 memRest，保存时原样合回
  const [me, mr] = splitKnown(row.memory, ['recent_messages', 'recent_budget_chars', 'summary_enabled', 'summary_trigger_chars', 'summary_keep_recent', 'summary_model']);
  Object.assign(mem, {
    recent_messages: Number(me['recent_messages'] ?? 12), recent_budget_chars: Number(me['recent_budget_chars'] ?? 3500),
    summary_enabled: me['summary_enabled'] === true, summary_trigger_chars: Number(me['summary_trigger_chars'] ?? 4000),
    summary_keep_recent: Number(me['summary_keep_recent'] ?? 6), summary_model: String(me['summary_model'] ?? ''),
  }); memRest = mr;
  const [ac, acr] = splitKnown(row.agent_client, ['enabled', 'instructions', 'active_tool_limit']);
  const directAgentClientDefault = row.tools?.agent_direct?.enabled === true;
  const inheritedAgentClient = !row.agent_client && directAgentClientDefault;
  Object.assign(agentClient, {
    configured: !!row.agent_client,
    inherited: inheritedAgentClient,
    enabled: ac['enabled'] === false ? false : ac['enabled'] === true || directAgentClientDefault,
    instructions: String(ac['instructions'] ?? ''),
    active_tool_limit: Number(ac['active_tool_limit'] ?? 8),
  }); agentClientRest = acr;
  const [bu, bur] = splitKnown(row.budget, ['enabled', 'window', 'window_hours', 'hard_cost_usd', 'hard_tokens', 'soft_cost_usd', 'soft_tokens']);
  const windowFromHours = Number(bu['window_hours']) === 1 ? 'hour' : Number(bu['window_hours']) === 720 ? 'month' : 'day';
  const win = ['hour', 'day', 'month'].includes(String(bu['window'])) ? String(bu['window']) as 'hour' | 'day' | 'month' : windowFromHours;
  Object.assign(budget, {
    enabled: !!row.budget && bu['enabled'] !== false,
    window: win,
    hard_cost_usd: bu['hard_cost_usd'] == null ? undefined : Number(bu['hard_cost_usd']),
    hard_tokens: bu['hard_tokens'] == null ? undefined : Number(bu['hard_tokens']),
  });
  budgetRest = bur;
  for (const source of tl.sources) if (source.provider) void loadScopes(source);
  saveError.value = ''; formGuard.begin();
  open.value = true;
}
function parseJson(label: string, text: string): Record<string, unknown> | undefined {
  const t = text.trim();
  if (!t) return undefined;
  try { return JSON.parse(t) as Record<string, unknown>; }
  catch { throw new Error(`${label} 不是合法 JSON`); }
}
async function save(): Promise<void> {
  if (!s.can('routes:write') || saving.value) return;
  saveError.value = '';
  let rerank, scopes;
  try {
    // Validate before checking for an empty selection so unbinding a library cannot silently discard its scope.
    if (kn.kb_ids.length && form.target !== 'llm' && kn.answer_policy === 'strict') throw new Error('严格依据需要中枢托管的 llm 目标。');
    scopes = serializeScopes(kn.scopes, kn.kb_ids);
    if (kn.kb_ids.length) {
      checkRetrievalLimits(kn.top_k, kn.min_score);
      if (kn.inject === 'doc' && (!Number.isInteger(kn.max_docs) || kn.max_docs < 1 || kn.max_docs > 20)) throw new Error('整篇篇数上限请填写 1 到 20 的整数。');
      rerank = serializeRerank(kn.rerank, rankers.value);
    }
  } catch (e) {
    routeFormTab.value = 'knowledge';
    saveError.value = (e as Error).message;
    return;
  }
  saving.value = true;
  try {
    // 防御：表单字段一律先 String 兜底再 trim，任何字段为 undefined/null 都不会炸（读到异常路由行也能编辑保存）
    const TR = (v: unknown): string => String(v ?? '').trim();
    // 结构化控件装配回 JSON；空值键不写入，*Rest 里的高级键原样合回
    const drop = (o: Record<string, unknown>): Record<string, unknown> | undefined => {
      const out = Object.fromEntries(Object.entries(o).filter(([, v]) => v !== '' && v !== undefined && v !== null));
      return Object.keys(out).length ? out : undefined;
    };
    if (ap.type === 'business_webhook' && !TR(ap.url)) throw new Error('高风险审批承接选择业务侧 webhook 时，审批意图接收地址必填');
    const sourceCfgs = tl.sources.filter((source) => source.provider).map((source) => ({
      provider: source.provider,
      allow: source.allow,
      ...(source.subject_field.trim() ? { subject_field: source.subject_field.trim() } : {}),
      ...source.rest,
    }));
    const builtinCfg = tl.send_channels.length || Object.keys(builtinRest).length || Object.keys(sendRest).length
      ? drop({ ...(tl.send_channels.length || Object.keys(sendRest).length ? { send_message: { channels: tl.send_channels, ...sendRest } } : {}), ...builtinRest })
      : undefined;
    const approvalCfg = ap.type ? drop({ type: ap.type, ...(ap.type === 'business_webhook' ? { url: TR(ap.url) } : {}), ...apRest }) : undefined;
    const directWriteTools = validateAgentDirectNames('write_tools', '本地 Agent 允许的写操作');
    const directForceApprovalTools = validateAgentDirectNames('force_approval_tools', '本地 Agent 额外强制审批');
    const directWrites = new Set(directWriteTools);
    const directForceOutsideWrites = directForceApprovalTools.filter((name) => !directWrites.has(name));
    if (directForceOutsideWrites.length) throw new Error(`额外强制审批必须是已允许写操作的子集：${directForceOutsideWrites.join(', ')}`);
    const agentDirectCfg = (agentDirect.configured || agentDirect.enabled || directWriteTools.length || directForceApprovalTools.length || Object.keys(agentDirectRest).length)
      ? {
        enabled: agentDirect.enabled,
        ...(directWriteTools.length ? { write_tools: directWriteTools } : {}),
        ...(directForceApprovalTools.length ? { force_approval_tools: directForceApprovalTools } : {}),
        ...agentDirectRest,
      }
      : undefined;
    const hasAudienceFilters = au.keywords.length || au.clients.length || au.channels.length || au.tenants.length || au.roles.length || au.principals.length || au.audiences.length;
    const audienceCfg = (au.enabled || au.auto || au.anonymous || au.priority !== 0 || hasAudienceFilters || Object.keys(audienceRest).length)
      ? drop({
        enabled: au.enabled || !!hasAudienceFilters,
        ...(au.auto ? { auto: true } : {}),
        ...(au.anonymous ? { anonymous: true } : {}),
        ...(au.priority !== 0 ? { priority: au.priority } : {}),
        ...(au.keywords.length ? { keywords: au.keywords } : {}),
        ...(au.clients.length ? { clients: au.clients } : {}),
        ...(au.channels.length ? { channels: au.channels } : {}),
        ...(au.tenants.length ? { tenants: au.tenants } : {}),
        ...(au.roles.length ? { roles: au.roles } : {}),
        ...(au.principals.length ? { principals: au.principals } : {}),
        ...(au.audiences.length ? { audiences: au.audiences } : {}),
        ...audienceRest,
      })
      : undefined;
    const body: Record<string, unknown> = {
      route_key: TR(form.route_key), name: TR(form.name) || TR(form.route_key),
      target: form.target, project: TR(form.project) || undefined, profile: TR(form.profile) || undefined,
      permission: form.permission || 'full',
      session_policy: form.session_policy,
      session_key_field: TR(form.session_key_field) || undefined,
      session_fixed_id: TR(form.session_fixed_id) || undefined,
      target_config: form.target === 'llm'
        ? drop({
          credential: llm.credential.trim(), model: llm.model.trim(), system_prompt: llm.system_prompt.trim(),
          input: drop({
            ...(vis.on ? { image: {
              ...(vis.credential.trim() ? { credential: vis.credential.trim() } : {}),
              ...(vis.model.trim() ? { model: vis.model.trim() } : {}),
              mode: vis.mode,
              ...(vis.mode === 'tool' && vis.max_calls && vis.max_calls !== 6 ? { max_calls: vis.max_calls } : {}),
              ...visRest,
            } } : {}),
            ...(voice.on ? { audio: {
              ...(voice.mode === 'transcribe' && voice.credential.trim() ? { credential: voice.credential.trim() } : {}),
              ...(voice.mode === 'transcribe' && voice.model.trim() ? { model: voice.model.trim() } : {}),
              ...(voice.mode === 'transcribe' ? { protocol: voice.protocol } : {}),
              mode: voice.mode,
              ...(voice.max_bytes_mb && voice.max_bytes_mb !== 12 ? { max_bytes: Math.round(voice.max_bytes_mb * 1024 * 1024) } : {}),
              ...voiceRest,
            } } : {}),
            ...(fileInput.on ? { file: {
              ...((fileInput.mode === 'summarize' || fileInput.mode === 'inline') && fileInput.credential.trim() ? { credential: fileInput.credential.trim() } : {}),
              ...((fileInput.mode === 'summarize' || fileInput.mode === 'inline') && fileInput.model.trim() ? { model: fileInput.model.trim() } : {}),
              mode: fileInput.mode,
              ...(fileInput.max_bytes_mb && fileInput.max_bytes_mb !== 20 ? { max_bytes: Math.round(fileInput.max_bytes_mb * 1024 * 1024) } : {}),
              ...(fileInput.max_chars && fileInput.max_chars !== 24000 ? { max_chars: fileInput.max_chars } : {}),
              ...fileRest,
            } } : {}),
            ...inputRest,
          }),
          ...llmRest,
        })
        : parseJson('target_config', form.target_config),
      knowledge: kn.kb_ids.length ? {
        kb_ids: kn.kb_ids, top_k: kn.top_k, inject: kn.inject, min_score: kn.min_score,
        ...(kn.inject === 'doc' ? { max_docs: kn.max_docs } : {}), ...(kn.page_boost ? { page_boost: true } : {}),
        ...(kn.answer_policy !== 'reference' ? { answer_policy: kn.answer_policy } : {}),
        ...(!kn.show_citations ? { show_citations: false } : {}),
        ...(explicitRetrieval || kn.retrieval === 'hybrid' ? { retrieval: kn.retrieval } : {}),
        ...(rerank ? { rerank } : {}), ...(scopes ? { scopes } : {}), ...knRest,
      } : undefined,
      delivery: dv.type
        ? drop({ type: dv.type, ...(dv.type === 'webhook' ? { url: dv.url.trim() } : dv.type === 'channel' ? { channel: dv.channel.trim(), to_field: dv.to_field.trim(), to: dv.to.trim() } : { to_field: dv.to_field.trim(), to: dv.to.trim() }), ...dvRest })
        : undefined,
      retry: rt.max > 0 ? { max: rt.max, backoff_ms: rt.backoff_ms, ...rtRest } : undefined,
      // tools：业务工具源(sources)、全局调用预算、中枢内置动作与审批承接分离。
      tools: (sourceCfgs.length || builtinCfg || approvalCfg || agentDirectCfg || Object.keys(tlRest).length)
        ? {
          ...(sourceCfgs.length ? { sources: sourceCfgs, max_calls: tl.max_calls } : {}),
          ...(builtinCfg ? { builtin: builtinCfg } : {}),
          ...(approvalCfg ? { approval: approvalCfg } : {}),
          ...(agentDirectCfg ? { agent_direct: agentDirectCfg } : {}),
          ...tlRest,
        }
        : undefined,
      audience: audienceCfg,
      // 记忆层：默认且未开摘要、无高级键 → 不写；否则落配置
      memory: (mem.summary_enabled || mem.recent_messages !== 12 || mem.recent_budget_chars !== 3500 || Object.keys(memRest).length)
        ? {
          recent_messages: mem.recent_messages, recent_budget_chars: mem.recent_budget_chars, summary_enabled: mem.summary_enabled,
          ...(mem.summary_enabled ? { summary_trigger_chars: mem.summary_trigger_chars, summary_keep_recent: mem.summary_keep_recent, ...(mem.summary_model.trim() ? { summary_model: mem.summary_model.trim() } : {}) } : {}),
          ...memRest,
        }
        : undefined,
      agent_client: (agentClient.configured || agentClient.inherited || agentClient.enabled || agentClient.instructions.trim() || agentClient.active_tool_limit !== 8 || Object.keys(agentClientRest).length)
        ? {
          enabled: agentClient.enabled,
          ...(agentClient.instructions.trim() ? { instructions: agentClient.instructions.trim() } : {}),
          ...(agentClient.active_tool_limit !== 8 ? { active_tool_limit: agentClient.active_tool_limit } : {}),
          ...agentClientRest,
        }
        : undefined,
      budget: (budget.enabled && (Number(budget.hard_cost_usd) > 0 || Number(budget.hard_tokens) > 0 || Object.keys(budgetRest).length))
        ? {
          enabled: true,
          window: budget.window,
          ...(Number(budget.hard_cost_usd) > 0 ? { hard_cost_usd: Number(budget.hard_cost_usd) } : {}),
          ...(Number(budget.hard_tokens) > 0 ? { hard_tokens: Math.round(Number(budget.hard_tokens)) } : {}),
          ...budgetRest,
        }
        : undefined,
      description: TR(form.description) || undefined, enabled: form.enabled,
    };
    await api('/admin/api/routes', { method: 'POST', body: JSON.stringify(body) });
    formGuard.markSaved(); ElMessage.success('已保存'); open.value = false;
    if (returnToClient.value) await returnToClientDraft();
    else await load();
  } catch (e) { saveError.value = `未能确认保存成功：${(e as Error).message}。输入已保留，请核对后重试。`; }
  finally { saving.value = false; }
}
async function del(key: string): Promise<void> {
  if (!s.can('routes:write')) return;
  try { await api('/admin/api/routes/' + encodeURIComponent(key), { method: 'DELETE' }); await load(); }
  catch (e) { ElMessage.error((e as Error).message); }
}

// ---- 调用代码 ----
const codeOpen = ref(false);
const codeTab = ref('curl');
const codeRoute = ref<any | null>(null);
const codeClientId = ref('');
const eligibleClients = computed(() => clients.value.filter((c) => canCallRoute(c, codeRoute.value?.route_key)));
const codeClient = computed(() => eligibleClients.value.find((c) => c.app_id === codeClientId.value));
const codeCoverage = computed(() => codeRoute.value ? coverage(codeRoute.value) : null);
// 目标是执行器类时，多给一页「执行器接入」
const codeTargetIsExecutor = computed(() => targetOptions.value.find((t) => t.name === codeRoute.value?.target)?.kind === 'executor');
function openCode(row: any): void {
  codeRoute.value = row;
  codeTab.value = 'curl';
  const eligible = eligibleClients.value;
  if (!eligible.length) { ElMessage.warning(`没有已启用且可调用本路由的接入方。请到「接入方」创建或启用应用，并将 ${row.route_key} 加入可调路由。`); return; }
  codeClientId.value = eligible[0]!.app_id;
  codeOpen.value = true;
}
const callSnippets = computed(() => codeRoute.value && codeClient.value
  ? buildRouteCallSnippets(codeRoute.value, codeClient.value, kernelOrigin())
  : { curl: '', node: '', python: '', php: '', skill: '' });
const phpCode = computed(() => callSnippets.value.php);
const curlCode = computed(() => callSnippets.value.curl);
const nodeCode = computed(() => callSnippets.value.node);
const pythonCode = computed(() => callSnippets.value.python);
const skillCode = computed(() => callSnippets.value.skill);
// 承接方向：后台只交付本次连接参数；稳定流程由公开、可版本化的 Skill 承载。
const execCode = computed(() => {
  const r = codeRoute.value;
  if (!r) return '';
  const base = kernelOrigin();
  return `# 任务：把本机安全接入百灵中枢执行器

请先读取并严格执行这份版本化接入 Skill：
${base}/connect/skills/connect-bailinghub-executor/SKILL.md

本次连接参数：
- HUB_URL: ${base}
- TARGET: ${r.target}
- ROUTE_CONTEXT: ${r.route_key}（仅供理解场景，执行器按 TARGET 认领）
- EXECUTOR_ID: 先询问用户并取得确认，不得自行猜测

执行要求：
1. 如果运行时原生支持 Skill，可将上述文档及其 references 作为 Skill 使用；否则把它当作机器可读操作手册执行，不要因缺少原生 Skill 功能而改写协议。
2. 先完成文档中的环境预检和模式选择。默认使用官方通用执行器，只有能可靠维护常驻循环时才走直连协议。
3. 执行器令牌必须让用户在本机隐藏输入或通过可信 secret manager 注入；不得要求用户把令牌粘贴进对话，不得写入命令参数、脚本、仓库或日志。
4. 完成后只汇报 executor_id、target、运行时、常驻方式和验证结果，禁止回显任何密钥。
5. 成功标准：控制台显示同一 executor_id 在线且 target 为「${r.target}」，专用测试任务返回真实处理结果而不是原样复读。`;
});

async function loadDependencies(): Promise<void> {
  if (dependenciesLoading.value) return;
  dependenciesLoading.value = true; dependencyErrors.value = [];
  try {
    if (s.can('targets:read')) {
      try {
        const ts = await api<any[]>('/admin/api/targets');
        // 后缀不代表执行能力；合法自定义执行目标也可能以 -notify 结尾。
        targetOptions.value = ts;
        notifyTargetsRaw.value = ts.filter((t) => t.name.endsWith('-notify'));
      } catch { dependencyErrors.value.push('调度目标'); }
    }
    if (s.can('runs:read')) {
      try { execs.value = await api('/admin/api/executors'); } catch { dependencyErrors.value.push('执行器状态'); }
    }
    if (s.can('projects:read')) {
      try { projectNames.value = (await api<any[]>('/admin/api/projects')).map((p) => p.name); } catch { dependencyErrors.value.push('项目目录'); }
    }
    if (s.can('clients:read')) {
      try { clients.value = await api('/admin/api/clients'); } catch { dependencyErrors.value.push('接入方'); }
    }
    // 路由的入口/渠道绑定用于会话策略提示；读取失败时显示独立提示，不冒充空配置。
    if (s.can('routes:read')) {
      try { chatEntries.value = await api('/admin/api/chat-entries'); } catch { dependencyErrors.value.push('聊天入口'); }
    }
    if (s.can('channels:read')) {
      try { channels.value = await api('/admin/api/channels'); } catch { dependencyErrors.value.push('渠道'); }
    }
    // 表单下拉的关联注册表（无权限时静默退化为 allow-create 手输）
    if (s.can('credentials:read')) {
      try { allCredentials.value = await api('/admin/api/credentials'); } catch { dependencyErrors.value.push('模型凭证'); }
    }
    if (s.can('kb:read')) {
      try { kbOptions.value = await api('/admin/api/kb'); } catch { dependencyErrors.value.push('知识库'); }
    }
    if (s.can('tools:read')) {
      try { providerOptions.value = await api('/admin/api/tool-providers'); } catch { dependencyErrors.value.push('工具源'); }
    }
  } finally { dependenciesLoading.value = false; }
}
onMounted(async () => {
  void routeSchema.load().catch(() => undefined);
  if (route.query.create === '1') openCreate();
  await Promise.all([load(), loadDependencies()]);
});
watch(() => route.query.create, (create) => { if (create === '1') openCreate(); });
</script>

<style scoped>
.saved-preview { display: flex; align-items: center; gap: 8px; margin-top: 4px; }
.retrieval-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 242px), 1fr)); gap: 0 18px; }
.retrieval-grid :deep(.el-form-item) { min-width: 0; }
.retrieval-grid .el-input-number { width: 100%; }
.head { display: flex; align-items: center; gap: 10px; }
.route-actions { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 8px 12px; }
.route-actions :deep(.el-button) { margin-left: 0; }
.muted { color: var(--el-text-color-secondary); font-size: 12px; }
.mono { font-family: var(--bz-mono); font-size: 12px; }
.ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.route-main,
.route-stack,
.status-stack {
  display: grid;
  gap: 4px;
  min-width: 0;
}
.route-main b {
  min-width: 0;
  overflow: hidden;
  color: var(--el-text-color-primary);
  font-size: 13px;
  font-weight: 650;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.route-stack > div,
.status-stack > div,
.feature-tags,
.code-route-tags {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  min-width: 0;
}
.coverage {
  font-size: 12px;
  line-height: 1.5;
  cursor: help;
}
.coverage.success { color: var(--el-color-success); }
.coverage.danger { color: var(--el-color-danger); }
.coverage.warning { color: var(--el-color-warning); }
.coverage.info { color: var(--el-text-color-secondary); }
.code-route-summary {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  margin-bottom: 12px;
  border: 1px solid var(--el-border-color-lighter);
}
.code-route-summary > div {
  min-width: 0;
  padding: 10px 12px;
  border-right: 1px solid var(--el-border-color-lighter);
  background: var(--el-fill-color-lighter);
}
.code-route-summary > div:last-child { border-right: 0; }
.code-route-summary span,
.code-route-summary em {
  display: block;
  color: var(--el-text-color-secondary);
  font-size: 12px;
  font-style: normal;
}
.code-route-summary b {
  display: block;
  margin: 4px 0 2px;
  overflow: hidden;
  color: var(--el-text-color-primary);
  font-size: 13px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.code-route-tags {
  margin: -2px 0 12px;
}
.route-form-tabs :deep(.el-tabs__content) { min-height: 360px; }
.scope-tag { color: var(--el-text-color-secondary); font-weight: normal; font-size: 12px; }
.field-warning { margin-left: 4px; color: var(--el-color-danger); cursor: help; font-size: 14px; vertical-align: -2px; }
.inline-row { display: flex; align-items: center; gap: 8px; }
.form-section-title {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 18px 0 12px;
  padding-top: 14px;
  border-top: 1px solid var(--el-border-color-lighter);
  color: var(--el-text-color-primary);
  font-size: 13px;
  font-weight: 650;
}
.tool-sources-head,
.tool-source-editor__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.tool-sources-head { margin-bottom: 12px; color: var(--el-text-color-primary); font-size: 13px; font-weight: 650; }
.tool-sources-empty { margin: -2px 0 18px; }
.tool-source-editor {
  margin-bottom: 18px;
  padding-top: 14px;
  border-top: 1px solid var(--el-border-color-lighter);
}
.tool-source-editor__head { margin-bottom: 10px; font-size: 12px; }
.agent-direct-title { margin-top: 6px; }
.agent-direct-alert { margin: -4px 0 14px; }
.agent-direct-catalog-summary {
  margin: -4px 0 14px;
  color: var(--el-text-color-secondary);
  font-size: 12px;
  line-height: 1.6;
}
.agent-direct-write-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  width: 100%;
  margin-bottom: 8px;
  color: var(--el-text-color-secondary);
  font-size: 12px;
}
.agent-direct-write-actions span { margin-right: auto; }
.agent-tool-option {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.agent-tool-option code {
  flex: 0 1 auto;
  overflow: hidden;
  color: var(--el-text-color-primary);
  font-family: var(--bz-mono);
  font-size: 12px;
  text-overflow: ellipsis;
}
.agent-tool-option__meta {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  color: var(--el-text-color-secondary);
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
@media (max-width: 900px) {
  .code-route-summary { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .code-route-summary > div:nth-child(2) { border-right: 0; }
  .code-route-summary > div:nth-child(-n + 2) { border-bottom: 1px solid var(--el-border-color-lighter); }
}
</style>
