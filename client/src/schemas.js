// 弹窗表单的字段定义，与后端 Mongoose 模型字段一一对应
// 字段属性：k 字段名 / label 标签 / type(text|textarea|select|number|checkbox) / options(数组或 'chapters') / half 半宽 / req 必填 / rows / ph / hint
export const SCHEMAS = {
  character: {
    title: '人物卡',
    collection: 'characters',
    defaults: { status: '在场' },
    fields: [
      { k: 'name', label: '姓名', type: 'text', ph: '如：沈砚舟', half: true, req: true },
      { k: 'alias', label: '字号 / 别称', type: 'text', ph: '如：阿舟', half: true },
      { k: 'role', label: '身份 / 职业', type: 'text', ph: '如：沈家船行掌账少东', half: true },
      { k: 'camp', label: '阵营 / 归属', type: 'text', ph: '如：闽南海商 · 沈家船行', half: true },
      { k: 'status', label: '当前状态', type: 'select', options: ['在场', '离场', '死亡'], half: true },
      { k: 'age', label: '年龄', type: 'text', ph: '如：18', half: true },
      { k: 'appearance', label: '外貌 / 标志物', type: 'textarea', rows: 2 },
      { k: 'personality', label: '性格', type: 'textarea', rows: 2 },
      { k: 'relations', label: '人物关系', type: 'textarea', rows: 2, ph: '一行一个，如：沈万川（叔父）' },
      { k: 'firstChapter', label: '首次出场', type: 'text', ph: '如：第一章 鲸波起东南', half: true },
      { k: 'tags', label: '标签', type: 'text', ph: '逗号分隔，如：主角, 沈家', half: true },
      { k: 'notes', label: '作者备注', type: 'textarea', rows: 2 },
    ],
  },
  setting: {
    title: '世界观设定',
    collection: 'settings',
    defaults: { category: '地理' },
    fields: [
      { k: 'category', label: '分类', type: 'select', options: ['地理', '金融', '海商', '朝廷', '风俗', '器物', '其他'], half: true },
      { k: 'title', label: '标题', type: 'text', half: true, req: true, ph: '如：月港' },
      { k: 'tags', label: '标签', type: 'text', half: true, ph: '逗号分隔' },
      { k: 'source', label: '来源 / 依据', type: 'text', half: true, ph: '书目、史料出处' },
      { k: 'content', label: '设定内容', type: 'textarea', rows: 5, req: true },
    ],
  },
  timeline: {
    title: '时间线事件',
    collection: 'timeline',
    defaults: {},
    fields: [
      { k: 'date', label: '时间', type: 'text', half: true, req: true, ph: '如：天启二年 六月' },
      { k: 'title', label: '事件标题', type: 'text', half: true, req: true, ph: '如：沈家船队自月港启航' },
      { k: 'place', label: '地点', type: 'text', half: true },
      { k: 'characters', label: '涉及人物', type: 'text', half: true, ph: '逗号分隔' },
      { k: 'chapterId', label: '关联章节', type: 'select', options: 'chapters' },
      { k: 'content', label: '事件内容', type: 'textarea', rows: 4 },
    ],
  },
  foreshadow: {
    title: '伏笔',
    collection: 'foreshadow',
    defaults: { status: '未回收' },
    fields: [
      { k: 'title', label: '伏笔名称', type: 'text', req: true, ph: '如：账簿缺页' },
      { k: 'status', label: '状态', type: 'select', options: ['未回收', '已回收', '弃用'], half: true },
      { k: 'plantedChapter', label: '埋设章节', type: 'select', options: 'chapters', half: true },
      { k: 'payoffChapter', label: '回收章节', type: 'select', options: 'chapters', half: true },
      { k: 'plantedLabel', label: '埋设章节（规划文本）', type: 'text', half: true, ph: '未建章节时填，如：卷一·第1章 遗物' },
      { k: 'payoffLabel', label: '回收章节（规划文本）', type: 'text', half: true, ph: '如：卷四·第118章 钱默倒柜台' },
      { k: 'content', label: '伏笔内容', type: 'textarea', rows: 3 },
      { k: 'notes', label: '备注 / 回收计划', type: 'textarea', rows: 2 },
    ],
  },
  library: {
    title: '资料',
    collection: 'library',
    defaults: { category: '其他' },
    fields: [
      { k: 'title', label: '资料标题', type: 'text', half: true, req: true },
      { k: 'category', label: '分类', type: 'select', options: ['大纲', '设定', '素材', '史实·海战', '史实·人物', '史实·制度', '史实·金融', '考据·勋贵', '其他'], half: true },
      { k: 'source', label: '来源', type: 'text', half: true, ph: '书名 / 史料 / 网址' },
      { k: 'url', label: '链接', type: 'text', half: true, ph: 'https://…' },
      { k: 'tags', label: '标签', type: 'text', ph: '逗号分隔，如：荷兰, 澳门' },
      { k: 'excerpt', label: '内容摘录', type: 'textarea', rows: 4, req: true },
      { k: 'note', label: '作者备注', type: 'textarea', rows: 2 },
    ],
  },
  memory: {
    title: '长期记忆',
    collection: 'memory',
    defaults: { type: '章节摘要', date: '' },
    fields: [
      { k: 'type', label: '记忆类型', type: 'select', options: ['章节摘要', '世界状态', '角色状态', '剧情决策', '写作约定'], half: true },
      { k: 'date', label: '日期', type: 'text', half: true, ph: 'YYYY-MM-DD（留空自动填今天）' },
      { k: 'title', label: '标题', type: 'text', req: true, ph: '如：第三章 剧情摘要' },
      { k: 'content', label: '记忆内容', type: 'textarea', rows: 5, req: true, ph: '写给“未来的自己”和 AI 看：发生了什么、决定了什么、需要注意什么。' },
      { k: 'tags', label: '标签', type: 'text' },
    ],
  },
  chapter: {
    title: '章节',
    collection: 'chapters',
    defaults: { status: '草稿' },
    fields: [
      { k: 'title', label: '章节标题', type: 'text', req: true, ph: '如：第四章 银潮暗涌' },
      { k: 'status', label: '写作状态', type: 'select', options: ['大纲', '草稿', '修订', '定稿'], half: true },
      { k: 'outline', label: '本章细纲（写前蓝图，进入写作包驱动 AI 生成）', type: 'textarea', rows: 5, ph: '本章必须演完的事件、目标、数字与章末钩子…' },
      { k: 'summary', label: '本章摘要（写后梗概，供记忆/审计/导出）', type: 'textarea', rows: 4, ph: '实际写成了什么、关键转折与局面变化…' },
    ],
  },
  project: {
    title: '新建作品',
    collection: '',
    defaults: { targetWords: 200000, dailyGoal: 2000, withSample: false },
    fields: [
      { k: 'title', label: '书名', type: 'text', req: true, ph: '如：晚明金融海商' },
      { k: 'volume', label: '卷名', type: 'text', half: true, ph: '如：第一卷 · 鲸波起东南' },
      { k: 'era', label: '时代背景', type: 'text', half: true, ph: '如：天启二年（1622）' },
      { k: 'logline', label: '一句话梗概', type: 'text', ph: '可选' },
      { k: 'targetWords', label: '本卷目标字数', type: 'number', half: true },
      { k: 'dailyGoal', label: '每日码字目标', type: 'number', half: true },
      { k: 'withSample', label: '装入示例数据', type: 'checkbox', hint: '写入《晚明金融海商》的示例章节 / 人物 / 设定 / 伏笔 / 记忆，之后可随时清空' },
    ],
  },
};

// 类型 → store 集合属性名
export const TYPE_TO_COLLECTION = Object.fromEntries(
  Object.entries(SCHEMAS)
    .filter(([, s]) => s.collection)
    .map(([k, s]) => [k, s.collection])
);
