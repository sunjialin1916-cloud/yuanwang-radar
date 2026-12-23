// 可编辑配置：所有阈值、主题映射、重点个股、监控时段都在这里。
// 修改本文件后重启服务或下一个调度周期生效；不要在本文件里放密钥。

export const config = {
  version: '1.0.0',
  timezone: 'Asia/Shanghai',
  server: { host: '127.0.0.1', port: 8787 },
  pollSeconds: 60,                    // 外围行情采集间隔（秒）
  tickAnalysisMinutes: 5,             // A股盘中分析/推送节拍（分钟），仅交易时段
  tickCron: '*/5 9-11,13-14 * * 1-5', // 可选：若你自己另建 DSH 定时任务可参考；本机自动分析由后台服务直接调度
  morningCron: '0 7-9/1 * * 1-5',     // 可选：外部 cron 参考；本机在 07:00-09:15 窗口内自动生成一次
  morningWindow: { start: '07:00', end: '09:15' },
  tradingSession: { morning: ['09:30', '11:30'], afternoon: ['13:00', '15:00'] },
  previewSession: { start: '09:15', end: '09:30' }, // 集合竞价阶段仅快照，不重复开新仓建议
  newsLookbackHours: 24,             // 早报默认回看（T-1 15:00 至当日 07:00 可由窗口计算覆盖）
  newsMinLookbackHours: 16,          // 周一早报自动回看至上周五 15:00
  stale: { eqSeconds: 180, indexSeconds: 180, usAfterHoursSeconds: 300, newsHours: 12 },
  storage: { keepDays: 180, maxSnapshots: 40000 },

  // 判定阈值（百分比）
  thresholds: {
    futureMove: 0.30,        // 美股期货/纳指期货 / 日经 / KOSPI 明显异动
    usPremove: 1.50,         // 美股盘前/盘后重点个股异动
    signFlipPct: 0.15,       // 较早快照方向反转所需最小幅度
    accel: 0.60,             // 较上次快照加速幅度（百分点）
    chinaProxyMove: 0.80,    // A50/恒指 明显大幅波动
    aBoardChase: 4.0,        // 板块已涨超此值视为追高
    aBoardStrong: 1.5,
    aBoardWeak: -1.5,
    // V2 开盘验证：隔夜只解释开盘，开盘后承接决定机会等级
    opening: {
      fadeGapPct: 0.8,          // 高开缺口达到此值才可能进入“高开兑现”判定
      fadeFromOpenPct: -0.5,    // 高开后自开盘跌破此幅度 → 高开兑现
      stallFromOpenPct: 0.2,    // 高开后自开盘不足此幅度 → 高开滞涨
      confirmFromOpenPct: 0.4,  // A级要求自开盘至少走强此幅度
      confirmMinDayPct: 1.0,    // A级要求当日涨幅至少达到此值（且未过热）
      watchFromOpenPct: 0.2,    // B级仅观察所需的最低自开盘幅度
      watchMinDayPct: 0.5,
    },
  },
  // 主题相对强弱权重：上下游弹性不同，用于机会排序（非收益预测）
  themeWeights: { positive: 0.9, negative: 0.75, chinaLink: 0.35 },

  // 监控标的：group 用于展示分组；impact 指向主题 id（见 themes）
  indices: [
    { id: 'NQ=F', name: '纳斯达克100期货', probe: 'hf_NQ', group: 'us_futures', region: 'US' },
    { id: 'ES=F', name: '标普500期货', probe: 'hf_ES', group: 'us_futures', region: 'US' },
    { id: 'YM=F', name: '道琼斯期货', probe: 'hf_YM', group: 'us_futures', region: 'US' },
    { id: '^NDX', name: '纳斯达克100', probe: '100.NDX', group: 'us', region: 'US' },
    { id: '^DJI', name: '道琼斯工业', probe: '100.DJIA', group: 'us', region: 'US' },
    { id: '^GSPC', name: '标普500', probe: '100.SPX', group: 'us', region: 'US' },
    { id: '^SOX', name: '费城半导体指数', probe: 'gb:sox', group: 'us', region: 'US' },
    { id: '^N225', name: '日经225', probe: '100.N225', group: 'jp', region: 'JP' },
    { id: '^KS11', name: '韩国KOSPI', probe: '100.KS11', group: 'kr', region: 'KR' },
    { id: '^TWII', name: '台湾加权', probe: '100.TWII', group: 'tw', region: 'TW' },
    { id: '^HSI', name: '恒生指数', probe: 'tx:r_hkHSI', group: 'hk', region: 'HK' },
    { id: '^HSCEI', name: '恒生国企', probe: 'tx:r_hkHSCEI', group: 'hk', region: 'HK' },
    { id: '^HSTECH', name: '恒生科技', probe: 'tx:r_hkHSTECH', group: 'hk', region: 'HK' },
    { id: '^FTSE', name: '英国富时100', probe: '100.FTSE', group: 'eu', region: 'EU' },
    { id: '^GDAXI', name: '德国DAX', probe: '100.GDAXI', group: 'eu', region: 'EU' },
    { id: '^FCHI', name: '法国CAC40', probe: '100.FCHI', group: 'eu', region: 'EU' },
    { id: '^STOXX50E', name: '欧洲斯托克50', probe: '100.SX5E', group: 'eu', region: 'EU' },
    { id: '^AXJO', name: '澳洲标普200', probe: '100.AS51', group: 'ap', region: 'AU' },
    { id: '^STI', name: '新加坡海峡时报', probe: '100.STI', group: 'ap', region: 'SG' },
    { id: 'DX=F', name: '美元指数', probe: '100.UDI', group: 'fx', region: 'US' },
  ],
  commodities: [
    { id: 'GC=F', name: 'COMEX黄金', probe: 'hf_GC', theme: 'gold', unit: '美元/盎司' },
    { id: 'SI=F', name: 'COMEX白银', probe: 'hf_SI', theme: 'gold', unit: '美元/盎司' },
    { id: 'CL=F', name: 'NYMEX原油', probe: 'hf_CL', theme: 'oil', unit: '美元/桶' },
    { id: 'HG=F', name: 'COMEX铜', probe: 'hf_HG', theme: 'copper', unit: '美分/磅' },
    { id: 'CHA50CFD', name: '富时中国A50期货', probe: 'hf_CHA50CFD', theme: 'china_proxy', unit: '点' },
    { id: 'HSI=F', name: '恒指期货(夜盘)', probe: 'hf_HSI', theme: 'china_proxy', unit: '点' },
  ],
  // 美股盘前/盘后/夜盘重点个股（新浪 gb_ 字段含盘前盘后或夜盘 ext 字段）
  usStocks: [
    { symbol: 'NVDA', name: '英伟达', themes: ['ai_compute', 'server', 'cpo'] },
    { symbol: 'AMD', name: '超威半导体', themes: ['ai_compute', 'cpu'] },
    { symbol: 'AVGO', name: '博通', themes: ['cpo', 'asic'] },
    { symbol: 'MU', name: '美光科技', themes: ['storage', 'semicap'] },
    { symbol: 'SNDK', name: '闪迪', themes: ['storage'] },
    { symbol: 'TSM', name: '台积电', themes: ['wafer', 'cowos'] },
    { symbol: 'ASML', name: '阿斯麦', themes: ['semicap', 'eu_tech'] },
    { symbol: 'AMAT', name: '应用材料', themes: ['semicap'] },
    { symbol: 'LRCX', name: '泛林集团', themes: ['semicap'] },
    { symbol: 'KLAC', name: '科磊', themes: ['semicap'] },
    { symbol: 'ARM', name: 'Arm', themes: ['cpu', 'ai_compute'] },
    { symbol: 'INTC', name: '英特尔', themes: ['cpu', 'wafer'] },
    { symbol: 'QCOM', name: '高通', themes: ['ai_end'] },
    { symbol: 'AAPL', name: '苹果', themes: ['ai_end', 'apple_chain'] },
    { symbol: 'MSFT', name: '微软', themes: ['ai_compute', 'cpo'] },
    { symbol: 'GOOGL', name: '谷歌', themes: ['ai_compute'] },
    { symbol: 'AMZN', name: '亚马逊', themes: ['ai_compute'] },
    { symbol: 'META', name: 'Meta', themes: ['ai_compute', 'cpo'] },
    { symbol: 'ORCL', name: '甲骨文', themes: ['ai_compute'] },
    { symbol: 'PLTR', name: 'Palantir', themes: ['ai_app'] },
    { symbol: 'TSLA', name: '特斯拉', themes: ['ev', 'robot'] },
    { symbol: 'BE', name: 'Bloom Energy', themes: ['ai_power'] },
    { symbol: 'GEV', name: 'GE Vernova', themes: ['ai_power'] },
    { symbol: 'JPM', name: '摩根大通', themes: ['us_fin'] },
    { symbol: 'BABA', name: '阿里巴巴ADR', themes: ['china_adr', 'ai_compute'] },
    { symbol: 'PDD', name: '拼多多ADR', themes: ['china_adr'] },
    { symbol: 'JD', name: '京东ADR', themes: ['china_adr'] },
    { symbol: 'BIDU', name: '百度ADR', themes: ['china_adr', 'ai_app'] },
    { symbol: 'NIO', name: '蔚来ADR', themes: ['china_adr', 'ev'] },
    { symbol: 'XPEV', name: '小鹏ADR', themes: ['china_adr', 'ev'] },
    { symbol: 'LI', name: '理想ADR', themes: ['china_adr', 'ev'] },
  ],
  // 日/韩/台/港重点个股：腾讯 qt.gtimg.cn 编码（jp/kr 为数字代码，hk 为 5 位）
  asiaStocks: [
    { symbol: '8035.T', name: '东京电子', probe: 'jp8035', market: 'JP', themes: ['semicap'] },
    { symbol: '6857.T', name: '爱德万测试', probe: 'jp6857', market: 'JP', themes: ['semicap', 'ate'] },
    { symbol: '6146.T', name: 'DISCO', probe: 'jp6146', market: 'JP', themes: ['semicap'] },
    { symbol: '6920.T', name: 'Lasertec', probe: 'jp6920', market: 'JP', themes: ['semicap'] },
    { symbol: '4063.T', name: '信越化学', probe: 'jp4063', market: 'JP', themes: ['wafer', 'materials'] },
    { symbol: '6324.T', name: 'Harmonic Drive', probe: 'jp6324', market: 'JP', themes: ['robot'] },
    { symbol: '6506.T', name: '安川电机', probe: 'jp6506', market: 'JP', themes: ['robot'] },
    { symbol: '6954.T', name: '发那科', probe: 'jp6954', market: 'JP', themes: ['robot'] },
    { symbol: '7011.T', name: '三菱重工', probe: 'jp7011', market: 'JP', themes: ['defense', 'ai_power'] },
    { symbol: '7203.T', name: '丰田汽车', probe: 'jp7203', market: 'JP', themes: ['ev'] },
    { symbol: '005930.KS', name: '三星电子', probe: 'kr005930', market: 'KR', themes: ['storage', 'wafer'] },
    { symbol: '000660.KS', name: 'SK海力士', probe: 'kr000660', market: 'KR', themes: ['storage', 'hbm'] },
    { symbol: '042700.KS', name: '韩美半导体', probe: 'kr042700', market: 'KR', themes: ['hbm'] },
    { symbol: '000990.KS', name: 'DB HiTek', probe: 'kr000990', market: 'KR', themes: ['foundry'] },
    { symbol: '373220.KS', name: 'LG新能源', probe: 'kr373220', market: 'KR', themes: ['battery'] },
    { symbol: '006400.KS', name: '三星SDI', probe: 'kr006400', market: 'KR', themes: ['battery'] },
    { symbol: '2330.TW', name: '台积电', probe: 'tw2330', market: 'TW', themes: ['wafer', 'cowos'] },
    { symbol: '2454.TW', name: '联发科', probe: 'tw2454', market: 'TW', themes: ['ai_end'] },
    { symbol: '2317.TW', name: '鸿海', probe: 'tw2317', market: 'TW', themes: ['server', 'apple_chain'] },
    { symbol: '2382.TW', name: '广达', probe: 'tw2382', market: 'TW', themes: ['server'] },
    { symbol: '2308.TW', name: '台达电', probe: 'tw2308', market: 'TW', themes: ['ai_power', 'server'] },
    { symbol: '00700.HK', name: '腾讯控股', probe: 'hk00700', market: 'HK', themes: ['hk_platform'] },
    { symbol: '09988.HK', name: '阿里巴巴-W', probe: 'hk09988', market: 'HK', themes: ['hk_platform'] },
    { symbol: '03690.HK', name: '美团-W', probe: 'hk03690', market: 'HK', themes: ['hk_platform'] },
    { symbol: '01810.HK', name: '小米集团-W', probe: 'hk01810', market: 'HK', themes: ['ai_end', 'ev'] },
    { symbol: '09881.HK', name: '中芯国际', probe: 'hk00981', market: 'HK', themes: ['foundry', 'semicap'] },
    { symbol: '01347.HK', name: '华虹半导体', probe: 'hk01347', market: 'HK', themes: ['foundry'] },
    { symbol: '02382.HK', name: '舜宇光学', probe: 'hk02382', market: 'HK', themes: ['ai_end', 'apple_chain'] },
    { symbol: '01211.HK', name: '比亚迪股份', probe: 'hk01211', market: 'HK', themes: ['ev', 'battery'] },
    { symbol: '09868.HK', name: '小鹏汽车-W', probe: 'hk09868', market: 'HK', themes: ['ev'] },
    { symbol: '01801.HK', name: '信达生物', probe: 'hk01801', market: 'HK', themes: ['biotech'] },
    { symbol: '06160.HK', name: '百济神州', probe: 'hk06160', market: 'HK', themes: ['biotech'] },
    { symbol: '09926.HK', name: '康方生物', probe: 'hk09926', market: 'HK', themes: ['biotech'] },
    { symbol: '01818.HK', name: '招金矿业', probe: 'hk01818', market: 'HK', themes: ['gold'] },
  ],
  // 东方财富 secid 编码的台股（腾讯不提供台股 2330 等日线实时；东财 secid 市场 178）。
  twStocks: [
    { symbol: '2330.TW', name: '台积电', secid: '178.2330', market: 'TW', themes: ['wafer', 'cowos', 'apple_chain'] },
    { symbol: '2317.TW', name: '鸿海', secid: '178.2317', market: 'TW', themes: ['server', 'apple_chain'] },
    { symbol: '2454.TW', name: '联发科', secid: '178.2454', market: 'TW', themes: ['ai_end'] },
    { symbol: '2308.TW', name: '台达电', secid: '178.2308', market: 'TW', themes: ['ai_power', 'server'] },
    { symbol: '2382.TW', name: '广达', secid: '178.2382', market: 'TW', themes: ['server'] },
  ],

  // 主题 → A股板块（来自 data/catalog/boards.json 的真实板块代码）
  // 传导方向：海外驱动变量与 A 股板块的关系；final 为最终输出判断的依据。
  themes: [
    { id: 'ai_compute', name: 'AI算力·海外云厂商资本开支', trigger: ['NVDA', 'AMD', 'MSFT', 'GOOGL', 'AMZN', 'META', 'ORCL', '^NDX', '^SOX', 'NQ=F'], direction: 'positive', boards: ['BK1134', 'BK1128', 'BK0877'], logic: '云厂商算力订单→光模块/交换机/服务器代工', counter: '海外算力回调或 capex 下修时，A股同类映射走弱' },
    { id: 'cpo', name: 'CPO/光模块', trigger: ['NVDA', 'AVGO', 'META', 'MSFT', '^NDX'], direction: 'positive', boards: ['BK1128', 'BK1134', 'BK0448'], logic: 'AI加速器集群→800G/1.6T光模块与高速铜连接，通信设备与算力概念为东亚映射', counter: '板块已大涨时追高性价比下降' },
    { id: 'server', name: 'AI服务器/PCB', trigger: ['NVDA', 'AVGO', 'AMD', '2317.TW', '2382.TW', 'NVDA.D'], direction: 'positive', boards: ['BK0877', 'BK0459', 'BK1134'], logic: '海外AI服务器链景气→PCB/覆铜板/连接器', counter: '铜价、汇率与覆铜板涨价影响中游毛利' },
    { id: 'storage', name: '存储芯片', trigger: ['MU', 'SNDK', '005930.KS', '000660.KS', '^SOX'], direction: 'positive', boards: ['BK1137', 'BK1036'], logic: '存储原厂价格与资本开支周期→A股存储模组/利基存储', counter: 'A股多为设计与封测，不完全跟随原厂报价' },
    { id: 'semicap', name: '半导体设备/材料', trigger: ['AMAT', 'LRCX', 'KLAC', 'ASML', '8035.T', '6857.T', '6146.T', '6920.T'], direction: 'positive', boards: ['BK1326', 'BK1137', 'BK1036'], logic: '海外设备景气与出口许可变化→A股设备/零部件替代', counter: '出口管制可能同时是风险与国产替代催化，需看消息方向' },
    { id: 'wafer', name: '晶圆代工/先进制程', trigger: ['TSM', '2330.TW', '005930.KS', 'INTC'], direction: 'positive', boards: ['BK1036', 'BK1326'], logic: '代工产能与资本开支上修→A股晶圆制造与配套', counter: 'A股先进制程受设备约束，弹性可能弱于台积电' },
    { id: 'hbm', name: 'HBM/先进封装', trigger: ['000660.KS', '042700.KS', '005930.KS', 'TSM'], direction: 'positive', boards: ['BK1036', 'BK1137', 'BK1326'], logic: 'HBM扩产→先进封装/键合/检测设备', counter: 'A股HBM纯正标的少，多为概念映射' },
    { id: 'cowos', name: 'CoWoS/先进封装产业链', trigger: ['TSM', '2330.TW', 'AMAT', 'LRCX'], direction: 'positive', boards: ['BK1036', 'BK1326'], logic: 'CoWoS扩产→封装设备与材料', counter: '扩产节奏与订单落地存在时滞' },
    { id: 'ai_power', name: 'AI电力/电源设备', trigger: ['GEV', 'BE', '2308.TW', '7011.T'], direction: 'positive', boards: ['BK0457', 'BK1034', 'BK0448'], logic: '数据中心缺电→燃气轮机/HVDC/变压器/服务器电源', counter: 'A股电力设备与海外订单相关度分层' },
    { id: 'ai_end', name: '消费电子/AI终端', trigger: ['AAPL', 'QCOM', 'ARM', '01810.HK', '02382.HK'], direction: 'positive', boards: ['BK1037', 'BK0666', 'BK1038'], logic: '新机备货与端侧AI→果链/消费电子零部件', counter: '果链受大客户订单份额影响，个股分化大' },
    { id: 'apple_chain', name: '苹果产业链', trigger: ['AAPL'], direction: 'positive', boards: ['BK0666', 'BK1037'], logic: '苹果指引与备货→A股果链', counter: '单一客户订单波动风险；台积电/高通等非果链专属不作为苹果链直接驱动' },
    { id: 'cpu', name: 'CPU/国产算力替代', trigger: ['INTC', 'AMD', 'ARM', 'QCOM'], direction: 'positive', boards: ['BK0969', 'BK1036', 'BK1134'], logic: '海外CPU/GPU新品与供给→国产算力替代情绪', counter: '国产替代更多由政策与订单驱动' },
    // 注：BK0969 为东财“汽车芯片”，此处保留是因为东财将其归入芯片设计，与国产CPU映射有重叠；板块名称以实际目录为准。
    { id: 'asic', name: 'ASIC/定制芯片', trigger: ['AVGO', 'ARM', 'MRVL'], direction: 'positive', boards: ['BK1036', 'BK1134'], logic: '云厂商自研ASIC→配套设计服务/IP', counter: '映射到A股标的多为间接受益' },
    { id: 'ai_app', name: 'AI应用/软件', trigger: ['PLTR', 'MSFT', 'GOOGL', 'BIDU'], direction: 'positive', boards: ['BK0737', 'BK0447', 'BK1046'], logic: '海外AI软件商业化进展→A股软件/AI应用情绪', counter: 'A股软件板块多受国内预算周期影响' },
    { id: 'us_fin', name: '全球央行/美债利率', trigger: ['JPM', '^GSPC', '^DJI'], direction: 'positive', boards: ['BK0473', 'BK0474', 'BK0475'], logic: '全球主要央行政策与美债利率→A股金融情绪与外资风险偏好', counter: 'A股银行更受国内政策与息差影响，海外央行决议不必然传导' },
    { id: 'ev', name: '新能源车/智能驾驶', trigger: ['TSLA', 'NIO', 'XPEV', 'LI', '01211.HK', '09868.HK', '01810.HK'], direction: 'positive', boards: ['BK1029', 'BK0481', 'BK0802'], logic: '特斯拉与中概新势力表现→A股整车/零部件', counter: '价格战压制整车毛利' },
    { id: 'battery', name: '锂电/固态电池', trigger: ['373220.KS', '006400.KS', '01211.HK', 'TSLA'], direction: 'positive', boards: ['BK1033', 'BK0968', 'BK1015'], logic: '海外电池厂资本开支与技术路线→A股电池链', counter: '碳酸锂价格与产能过剩压制盈利能力' },
    { id: 'robot', name: '人形机器人/执行器', trigger: ['TSLA', '6324.T', '6506.T', '6954.T'], direction: 'positive', boards: ['BK1184', 'BK1145', 'BK1100', 'BK1237'], logic: 'Optimus/海外工业机器人订单→减速器/丝杠/电机', counter: 'A股更多为送样预期，量产节奏不确定' },
    { id: 'gold', name: '黄金/贵金属', trigger: ['GC=F', 'SI=F', '01818.HK'], direction: 'positive', boards: ['BK1617', 'BK0732', 'BK0547'], logic: '美元与实际利率走弱→金价上行→黄金矿企/贵金属', counter: '金价急涨时金矿股可能冲高回落' },
    { id: 'copper', name: '工业金属/铜', trigger: ['HG=F', '^GSPC'], direction: 'positive', boards: ['BK1287', 'BK1027', 'BK0478'], logic: '铜价与全球制造业预期→铜矿/有色', counter: '铜价上涨提高下游电缆与PCB成本' },
    { id: 'oil', name: '石油石化/油气服务', trigger: ['CL=F', '^GSPC'], direction: 'positive', boards: ['BK0464', 'BK1275', 'BK1028'], logic: '油价与地缘事件→油气开采/油服', counter: '中下游炼化则成本上升' },
    { id: 'defense', name: '军工/商业航天', trigger: ['7011.T', '^N225'], direction: 'positive', boards: ['BK0490', 'BK0480', 'BK0963', 'BK0921'], logic: '地缘风险与海外军工订单→A股军工/商业航天', counter: '地缘事件驱动多为脉冲行情' },
    { id: 'biotech', name: '创新药/生物科技', trigger: ['01801.HK', '06160.HK', '09926.HK'], direction: 'positive', boards: ['BK1106', 'BK0727', 'BK1600'], logic: '港股生物科技与海外降息→A股创新药/CXO', counter: '集采与医保谈判压制价格' },
    { id: 'hk_platform', name: '港股平台经济', trigger: ['00700.HK', '09988.HK', '03690.HK'], direction: 'positive', boards: ['BK0447', 'BK0696', 'BK1046'], logic: '港股互联网与外资风险偏好→A股TMT/软件/游戏应用情绪', counter: '恒指与A股相关性并非稳定，且港股平台与A股映射存在错位' },
    { id: 'china_adr', name: '中概ADR/中国资产', trigger: ['BABA', 'PDD', 'JD', 'BIDU', 'NIO', 'XPEV', 'LI'], direction: 'positive', boards: ['BK0447', 'BK0737', 'BK0473'], logic: '中概与A50夜盘→次日A股风险偏好', counter: 'ADR财报/监管消息对个股影响可能大于大盘' },
    { id: 'china_proxy', name: 'A50/恒指期货风向标', trigger: ['CHA50CFD', 'HSI=F', '^HSI'], direction: 'positive', boards: ['BK0473', 'BK0475', 'BK0474'], logic: 'A50夜盘与恒指走势→A股开盘情绪', counter: 'A50流动性偏薄，易放大波动' },
    { id: 'eu_tech', name: '欧洲半导体/AI主题', trigger: ['ASML'], direction: 'positive', boards: ['BK1036', 'BK1326'], logic: '阿斯麦订单指引→全球半导体资本开支预期', counter: '欧洲时段已消化部分信息' },
  ],

  // 早报窗口内的关键日历提示（可选，用户可自行维护；不保证完整）
  calendarNotes: [
    { month: 1, hint: 'CES消费电子展（月初）→ 消费电子/AI硬件' },
    { month: 3, hint: '两会（月初）→ 政策主题；英伟达GTC（中下旬）→ AI算力' },
    { month: 4, hint: 'A股年报/一季报密集披露；台积电月度营收' },
    { month: 6, hint: 'COMPUTEX（台北电脑展）→ AI服务器/PC；苹果WWDC' },
    { month: 9, hint: '苹果秋季发布会；华为秋季新品' },
    { month: 10, hint: '国庆长假A股休市（注意外围累计波动）' },
    { month: 12, hint: '中央经济工作会议（中旬）→ 政策主线' },
  ],
};
