import mongoose from 'mongoose';
import { Chapter, Character, Setting, Timeline, Foreshadow, LibraryItem, Memory, CHILD_MODELS } from './models.js';
import { countWords, dateStr } from './utils.js';

/* ---------------- 示例作品元信息 ---------------- */
export function defaultSampleMeta() {
  return {
    title: '晚明金融海商',
    volume: '第一卷 · 鲸波起东南',
    era: '天启二年（1622）',
    logline: '天启二年，一个掌账的年轻人带着一本缺页的账簿，被卷入白银、海商与炮火之间。',
    targetWords: 200000,
    dailyGoal: 2000,
    dailyLog: {},
    isSample: true,
  };
}

export function emptyProjectMeta(title = '未命名作品') {
  return {
    title,
    volume: '',
    era: '',
    logline: '',
    targetWords: 200000,
    dailyGoal: 2000,
    dailyLog: {},
    isSample: false,
  };
}

/* ---------------- 清理某作品下的全部子数据 ---------------- */
export async function clearProjectData(projectId) {
  await Promise.all(CHILD_MODELS.map((M) => M.deleteMany({ projectId })));
}

/* ---------------- 示例数据（《晚明金融海商 · 第一卷 鲸波起东南》） ---------------- */
export async function seedProject(project) {
  const pid = project._id;
  await clearProjectData(pid);

  const today = dateStr();
  const ch1 = new mongoose.Types.ObjectId();
  const ch2 = new mongoose.Types.ObjectId();
  const ch3 = new mongoose.Types.ObjectId();

  const ch1Body = [
    '天启二年，六月。',
    '',
    '月港的潮水是在寅时涨起来的。沈砚舟站在沈家船行的石阶上，看那艘三桅福船的灯火一盏一盏被海雾吞没。',
    '“东家，货都点过了。”管账的老周把账簿递过来，指尖在最后一页停了一下，“只是……这一页，像是被人撕过。”',
    '沈砚舟接过账簿，就着码头上的风灯看。纸边是齐的，撕得极干净，像撕的人很熟悉这本账。',
    '他没有作声，只把账簿合上，揣进怀里。',
    '“开船。”叔父沈万川的声音从船楼上落下来，被海风吹得散了一半。',
    '锚链哗啦一声响，船头缓缓偏向东。沈砚舟回头望了一眼——晨雾里，月港的屋脊一层叠一层，像退潮后留在滩上的浪。',
    '他十六岁那年，父亲死在一趟往长崎的航线上。船回来了，人没有。',
    '那一年，账簿上也不见了一页。',
  ].join('\n');

  const ch2Body = [
    '月港的早市，是从船还没靠岸的时候开始的。',
    '',
    '牙行的伙计举着灯笼在码头上来回跑，嘴里念着今日的行情：生丝、瓷器、红糖，一样一样往上涨。沈砚舟跟在老周身后下了船，怀里的账簿硌着肋骨。',
    '“沈家的船，也怕抽分么？”有人在人堆里笑了一声。',
    '他抬头去看，那人已经不见了。',
  ].join('\n');

  await Chapter.insertMany([
    {
      _id: ch1, projectId: pid, title: '第一章 鲸波起东南', status: '草稿', order: 1,
      content: ch1Body, wordCount: countWords(ch1Body),
      summary: '沈家船队自月港启航前，沈砚舟发现账簿被人撕去一页，与两年前父亲死时旧事相似。叔父沈万川下令开船，船头东去。钩子：缺页之谜、父亲之死。',
    },
    {
      _id: ch2, projectId: pid, title: '第二章 月港银潮', status: '草稿', order: 2,
      content: ch2Body, wordCount: countWords(ch2Body),
      summary: '月港早市行情见涨；码头有人当众点破“沈家的船也怕抽分”，说明账簿缺页的消息可能已经外泄。',
    },
    {
      _id: ch3, projectId: pid, title: '第三章 澳门炮声', status: '草稿', order: 3,
      content: '', wordCount: 0,
      summary: '（大纲）荷兰舰队叩澳门，消息传回月港；沈家船行一批货被扣在濠镜澳。待写。',
    },
  ]);

  await Character.insertMany([
    {
      projectId: pid, name: '沈砚舟', alias: '阿舟', role: '沈家船行掌账少东', camp: '闽南海商 · 沈家船行', status: '在场', age: '18',
      appearance: '青布直裰，袖口总比旁人干净些；腰间挂一只旧算袋。',
      personality: '沉静，记性好，凡事算两遍；不轻易信人，也不轻易露怯。',
      relations: '沈万川（叔父）\n老周（管账先生，父亲旧部）',
      firstChapter: '第一章 鲸波起东南', tags: '主角, 沈家',
      notes: '示例主角卡，可按你的大纲替换。人物弧光：从“算账的人”变成“算局的人”。',
    },
    {
      projectId: pid, name: '沈万川', alias: '', role: '沈家船行当家', camp: '闽南海商 · 沈家船行', status: '在场', age: '45',
      appearance: '身形魁梧，左眉一道旧疤。', personality: '果决，话少，护短；对亡兄之事讳莫如深。',
      relations: '沈砚舟（侄儿）\n沈父（亡兄）', firstChapter: '第一章 鲸波起东南', tags: '沈家, 长辈',
      notes: '知道账簿缺页的内情，但不说。',
    },
    {
      projectId: pid, name: '老周', alias: '周德海', role: '沈家船行管账先生', camp: '沈家船行', status: '在场', age: '52',
      appearance: '瘦小，戴一副铜边眼镜（待考：明代眼镜称“叆叇”）。', personality: '谨慎，忠厚，心里有数。',
      relations: '沈父（旧主）\n沈砚舟（东家）', firstChapter: '第一章 鲸波起东南', tags: '沈家, 账房',
      notes: '第一个发现缺页的人；他知道的比说出来的多。',
    },
    {
      projectId: pid, name: '颜思齐', alias: '', role: '海商首领 · 台湾屯垦集团领袖', camp: '台湾魍港集团', status: '在场', age: '33',
      appearance: '（史实人物，可自由发挥）', personality: '豪爽重义，有领袖气度。',
      relations: '郑芝龙（部将）', firstChapter: '', tags: '史实, 海商',
      notes: '史实：天启元年（1621）率众赴台湾魍港一带屯垦；天启五年（1625）病逝。',
    },
    {
      projectId: pid, name: '郑芝龙', alias: '一官', role: '颜思齐部将 · 通事出身', camp: '台湾魍港集团', status: '在场', age: '18',
      appearance: '（史实人物，可自由发挥）', personality: '机敏，通多国语言，野心深藏。',
      relations: '颜思齐（首领）', firstChapter: '', tags: '史实, 海商',
      notes: '史实：1604 年生，天启二年约十八岁，与主角同龄；后为东南海上巨擘。',
    },
    {
      projectId: pid, name: '魏忠贤', alias: '', role: '司礼监太监', camp: '朝廷 · 内廷', status: '在场', age: '54',
      appearance: '', personality: '深谙权术，恩威并施。',
      relations: '', firstChapter: '', tags: '史实, 朝廷',
      notes: '史实：天启年间渐掌内廷，天启三年提督东厂。作为朝局背景人物。',
    },
  ]);

  await Setting.insertMany([
    {
      projectId: pid, category: '地理', title: '月港', tags: '月港, 漳州, 出海口', source: '',
      content: '漳州海澄月港。隆庆开关（1567）后的合法出海口，闽南商船自此南下吕宋（马尼拉）、东渡日本长崎。市镇依水而建，牙行、会馆、督饷馆聚集，市面通行“番银”。',
    },
    {
      projectId: pid, category: '地理', title: '澳门（濠镜澳）', tags: '澳门, 葡萄牙, 航线', source: '',
      content: '葡萄牙人自嘉靖年间居留澳门，筑城设炮台，是远东贸易枢纽，串联里斯本—果阿—马六甲—澳门—长崎航线。耶稣会士与通事在此聚集。',
    },
    {
      projectId: pid, category: '地理', title: '台湾魍港', tags: '台湾, 魍港, 屯垦', source: '',
      content: '台湾北港（魍港）一带，颜思齐、郑芝龙集团屯垦据点。闽南移民与海商在此补给、停泊、垦荒，是明廷管辖之外的海上灰色地带。',
    },
    {
      projectId: pid, category: '金融', title: '白银与一条鞭法', tags: '白银, 一条鞭法, 货币', source: '',
      content: '明中后期白银成为主要结算货币；一条鞭法将赋役折银征收，放大了全社会对白银的需求。海外白银主要经马尼拉大帆船贸易与日本银矿流入。白银的流向，就是本卷的暗线。',
    },
    {
      projectId: pid, category: '金融', title: '海商合股与账簿', tags: '合股, 账簿, 船行', source: '',
      content: '海商远航多采合股制：出资者称“伙”，按“股”分利。船行账簿记载货物、抽分、人工与分红，是各方信任所系——账簿少一页，人心就散一半。',
    },
    {
      projectId: pid, category: '海商', title: '船引、水饷与抽分', tags: '船引, 水饷, 抽分, 海禁', source: '',
      content: '明廷对出海商船发“船引”，按船征“水饷”，无引即以走私论处；月港设督饷馆征饷抽分。海商在禁与开之间谋利，“怕抽分”是所有人的软肋。',
    },
    {
      projectId: pid, category: '朝廷', title: '天启二年时局', tags: '天启, 时局, 魏忠贤, 辽事', source: '',
      content: '天启二年（1622）：辽东战事未息；五月山东白莲教徐鸿儒起事；朝中魏忠贤在内廷渐起，东林与阉党相争。朝廷注意力被牵制，东南海防更松，海上的人也更敢做事。',
    },
    {
      projectId: pid, category: '器物', title: '福船与佛郎机', tags: '福船, 佛郎机, 船具', source: '',
      content: '福船为福建主战/主运船型，尖底、水密隔舱，耐风浪；佛郎机炮随葡萄牙人传入，是海上争锋的利器。',
    },
  ]);

  await Timeline.insertMany([
    {
      projectId: pid, source: '史实', date: '天启二年 五月', title: '山东白莲教起事（史实）', place: '山东', characters: '', chapterId: '',
      content: '徐鸿儒在山东起事，明廷调兵镇压。大背景：朝廷注意力被牵制，东南海防更松。',
    },
    {
      projectId: pid, source: '史实', date: '天启二年 六月', title: '沈家船队自月港启航', place: '月港', characters: '沈砚舟, 沈万川, 老周', chapterId: String(ch1),
      content: '故事开端（第一章）。启航前夜，沈砚舟在账簿上发现被撕去的一页。',
    },
    {
      projectId: pid, source: '史实', date: '天启二年 六月', title: '荷兰舰队进攻澳门，被葡萄牙人击退（史实）', place: '澳门', characters: '', chapterId: String(ch3),
      content: '荷兰东印度公司舰队进攻澳门失败，转而觊觎澎湖。消息将震动整个东南海商圈，也是第三章的背景。',
    },
    {
      projectId: pid, source: '史实', date: '天启二年 七月', title: '荷兰人据澎湖、犯厦门（史实）', place: '澎湖 / 厦门', characters: '', chapterId: '',
      content: '荷兰人占据澎湖，袭扰福建沿海，明廷震动。海商航线受到直接威胁。',
    },
  ]);

  await Foreshadow.insertMany([
    {
      projectId: pid, title: '账簿缺页', status: '未回收', plantedChapter: String(ch1), payoffChapter: '',
      content: '沈家账簿被人撕去一页，与两年前沈父死时旧事相同，暗示船行内部有人动手脚。',
      notes: '计划在本卷中段揭示撕页人身份。',
    },
    {
      projectId: pid, title: '父亲的死', status: '未回收', plantedChapter: String(ch1), payoffChapter: '',
      content: '沈父两年前死在往长崎的航线上，船回来了，人没有。死因与那趟货有关。',
      notes: '主角身世线，最终真相的钩子。',
    },
    {
      projectId: pid, title: '码头上的那一声笑', status: '未回收', plantedChapter: String(ch2), payoffChapter: '',
      content: '第二章有人在月港码头当众点破“沈家的船也怕抽分”，暗示内部消息已经外泄。',
      notes: '可与“账簿缺页”合流为同一条线。',
    },
  ]);

  await LibraryItem.insertMany([
    {
      projectId: pid, title: '天启二年：荷兰舰队攻澳门', category: '史实·海战', source: '《明史·和兰传》及西文史料（待核）', url: '', tags: '荷兰, 澳门, 海战',
      excerpt: '天启二年（1622）六月，荷兰东印度公司舰队进攻葡萄牙人据守的澳门，被葡萄牙守军击退。此后荷兰人转向澎湖、台湾方向。',
      note: '可作第三章 / 第二卷大事件背景。',
    },
    {
      projectId: pid, title: '澎湖之役（1622–1624）', category: '史实·海战', source: '《明史·和兰传》（待核）', url: '', tags: '澎湖, 荷兰',
      excerpt: '荷兰人于天启二年占据澎湖；天启四年（1624）为明军所逐，转据台湾大员（今台南安平）。',
      note: '',
    },
    {
      projectId: pid, title: '颜思齐与郑芝龙', category: '史实·人物', source: '《台湾通史》等（待核）', url: '', tags: '颜思齐, 郑芝龙, 台湾',
      excerpt: '天启元年（1621），颜思齐率众自福建渡海至台湾魍港一带屯垦，郑芝龙（1604—1661）随行，时年十八。天启五年（1625）颜思齐病逝，郑芝龙统其众。',
      note: '郑芝龙与主角同龄，可作镜像人物。',
    },
    {
      projectId: pid, title: '月港与隆庆开关', category: '史实·制度', source: '《东西洋考》（待核）', url: '', tags: '月港, 海禁, 船引',
      excerpt: '隆庆元年（1567），明廷部分开放海禁，漳州海澄月港成为合法出海口岸，设督饷馆征收船饷，商船须领船引方可出海。',
      note: '',
    },
    {
      projectId: pid, title: '明代白银、一条鞭法与海贸', category: '史实·金融', source: '万明《明代白银货币化研究》等（待核）', url: '', tags: '白银, 一条鞭法, 金融',
      excerpt: '明中后期白银成为主要货币；一条鞭法将赋役折银征收，放大了对白银的需求。海外白银主要经马尼拉（大帆船贸易）与日本流入。',
      note: '全书的经济底层逻辑。',
    },
    {
      projectId: pid, title: '开国功臣的爵位世袭：曹国公与信国公', category: '考据·勋贵', source: '（待考据：查《明史·功臣世表》与《明实录》）', url: '', tags: '勋贵, 世袭, 曹国公, 信国公',
      excerpt: '曹国公（李贞、李文忠一系）、信国公（汤和一系）等明初开国勋贵世袭爵位，明代中后期多有停袭、革爵、复爵之变，可作书中勋贵家族兴衰的参照。',
      note: '你在研究的主题，建议补充具体世系年表。',
    },
  ]);

  await Memory.insertMany([
    {
      projectId: pid, type: '写作约定', date: today, title: '文风与体例', tags: '文风, 体例',
      content: '白话为骨，夹地道晚明行业用语（东家、掌柜、抽分、番货、船引）；对话说人话、直接接茬、带私心与动作神态；不用现代词汇与网络语；每章 2600—3200 字，章末落在具体异变或悬念钩子上；第三人称限知视角。',
    },
    {
      projectId: pid, type: '世界状态', date: today, title: '天启二年 · 东南海商格局', tags: '世界状态',
      content: '天启二年（1622），大明内忧外患：辽事未平，山东白莲教起事，魏忠贤在内廷渐起。白银经月港、澳门、马尼拉、长崎之间流动，闽南海商在“禁”与“开”的缝隙里谋利。荷兰人（红毛番）虎视澳门与澎湖。',
    },
    {
      projectId: pid, type: '角色状态', date: today, title: '沈砚舟', tags: '主角',
      content: '十八岁，沈家船行掌账少东。十六岁那年父亲死在往长崎的航线上，船回人未回。性沉静，记性好，凡事算两遍。当前带着一本缺页的账簿，随叔父的船队出海。',
    },
    {
      projectId: pid, type: '章节摘要', date: today, title: '第一章 鲸波起东南', tags: '第一章',
      content: '沈家船队自月港启航前，沈砚舟发现账簿被人撕去一页，与两年前父亲死时旧事相似。叔父沈万川下令开船。钩子：缺页之谜、父亲之死。',
    },
    {
      projectId: pid, type: '章节摘要', date: today, title: '第二章 月港银潮', tags: '第二章',
      content: '月港早市行情见涨；码头有人当众点破“沈家的船也怕抽分”，说明账簿的事可能已经传了出去。',
    },
  ]);

  project.dailyLog = {};
  project.isSample = true;
  project.markModified('dailyLog');
  await project.save();
  return project;
}
