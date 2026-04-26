import YahooFinance from 'yahoo-finance2';
import { RSI, MACD, SMA } from 'technicalindicators';

const yahooFinance = new YahooFinance();

export const revalidate = 0; 

// 通用数据获取与核心指标计算函数 (含做空辅助指标)
async function getTickerData(ticker: string, period1Str: string, includeAdvanced = false) {
  try {
    const dailyData = await yahooFinance.historical(ticker, {
      period1: period1Str,
      period2: new Date(),
      interval: '1d',
    });
    
    if (!dailyData || dailyData.length === 0) throw new Error("No data returned");

    const closesDaily = dailyData.map((d) => d.close);
    const rsiInput = { values: closesDaily, period: 14 };
    const rsiResult = RSI.calculate(rsiInput);
    const currentRSI = rsiResult.length > 0 ? rsiResult[rsiResult.length - 1] : 50;
    const currentPrice = closesDaily[closesDaily.length - 1] || 0;

    let result: any = { ticker, price: currentPrice, rsi: currentRSI, error: false };

    if (includeAdvanced) {
      // 1. 月线 MACD 计算 (大趋势防线)
      const monthlyData = await yahooFinance.historical(ticker, {
        period1: period1Str,
        period2: new Date(),
        interval: '1mo',
      });
      let isMacdDeadCross = false;
      if (monthlyData && monthlyData.length > 0) {
        const closesMonthly = monthlyData.map((d) => d.close);
        const macdResult = MACD.calculate({ values: closesMonthly, fastPeriod: 12, slowPeriod: 26, signalPeriod: 9, SimpleMAOscillator: false, SimpleMASignal: false });
        const currentMACD = macdResult[macdResult.length - 1];
        isMacdDeadCross = !!(currentMACD && currentMACD.MACD !== undefined && currentMACD.signal !== undefined && currentMACD.MACD < currentMACD.signal);
      }
      result.isMacdDeadCross = isMacdDeadCross;

      // 2. 长线均线 (MA50, MA200)
      const sma50 = SMA.calculate({ values: closesDaily, period: 50 });
      const sma200 = SMA.calculate({ values: closesDaily, period: 200 });
      result.ma50 = sma50.length > 0 ? sma50[sma50.length - 1] : 0;
      result.ma200 = sma200.length > 0 ? sma200[sma200.length - 1] : 0;

      // 3. 历史波动率 (HV)
      let returns =[];
      for(let i = closesDaily.length - 20; i < closesDaily.length; i++) {
        if(i > 0) returns.push((closesDaily[i] - closesDaily[i-1]) / closesDaily[i-1]);
      }
      const meanReturn = returns.reduce((a, b) => a + b, 0) / returns.length;
      const variance = returns.reduce((a, b) => a + Math.pow(b - meanReturn, 2), 0) / returns.length;
      result.hv = Math.sqrt(variance) * Math.sqrt(252) * 100;

      // 4. 实时回测
      let rsiSignals = 0, wins = 0, lastSignalIdx = -999;
      for (let k = 0; k < rsiResult.length - 120; k++) {
        if (rsiResult[k] < 35 && (k - lastSignalIdx) > 15) {
          rsiSignals++;
          if (closesDaily[k + 14 + 120] > closesDaily[k + 14]) wins++;
          lastSignalIdx = k;
        }
      }
      result.backtest = { signals: rsiSignals, wins: wins, winRate: rsiSignals > 0 ? ((wins / rsiSignals) * 100).toFixed(0) : "N/A" };

      // ==========================================
      // 🚨 5. 做空雷达专属指标 (V7.0 新增)
      // ==========================================
      // A. 日线级别 MACD
      const dailyMacdResult = MACD.calculate({ values: closesDaily, fastPeriod: 12, slowPeriod: 26, signalPeriod: 9, SimpleMAOscillator: false, SimpleMASignal: false });
      const currentDailyMACD = dailyMacdResult[dailyMacdResult.length - 1];
      // 高位死叉判定：MACD线跌破Signal线，且MACD处于零轴上方
      result.isDailyMacdDeadCross = !!(currentDailyMACD && currentDailyMACD.MACD !== undefined && currentDailyMACD.signal !== undefined && currentDailyMACD.MACD < currentDailyMACD.signal && currentDailyMACD.MACD > 0);
      
      // B. 20日均线 (防守线/破位线)
      const sma20 = SMA.calculate({ values: closesDaily, period: 20 });
      result.ma20 = sma20.length > 0 ? sma20[sma20.length - 1] : 0;

      // C. 近 10 天是否曾出现过超买 (RSI >= 70) 记忆功能
      const recentRSI = rsiResult.slice(-10);
      result.wasOverboughtRecently = recentRSI.some(r => r >= 70);
    }

    return result;
  } catch (error) {
    console.error(`Error fetching ${ticker}:`, error);
    return { ticker, price: 0, rsi: 50, isMacdDeadCross: false, error: true };
  }
}

export default async function Dashboard(props: any) {
  const searchParams = await props.searchParams;
  const rawCustom = searchParams?.customTicker?.trim();
  const rawSelect = searchParams?.ticker;
  const selectedTicker = (rawCustom ? rawCustom : (rawSelect || 'QQQ')).toUpperCase();

  const dateTwoYearsAgo = new Date();
  dateTwoYearsAgo.setFullYear(dateTwoYearsAgo.getFullYear() - 2);
  const period1Str = dateTwoYearsAgo.toISOString().split('T')[0];

  const[vixDataRaw, qqqData, spyData, smhData, selectedData] = await Promise.all([
    yahooFinance.quote('^VIX').catch(() => ({ regularMarketPrice: 0 })),
    getTickerData('QQQ', period1Str, false),
    getTickerData('SPY', period1Str, false),
    getTickerData('SMH', period1Str, false),
    getTickerData(selectedTicker, period1Str, true) 
  ]);

  const vixPrice = vixDataRaw.regularMarketPrice || 0;

  // --- 做多决策引擎逻辑 ---
  let score = 0, marketState = "中性 (观望)", stateColor = "text-gray-500", positionAdv = "0% (空仓等待)";
  let leapsStrike = 0, leapsDateStr = "-", leapsRisk = "-", strategyType = "观望";
  let pmccStrike = 0, pmccDateStr = "-";

  // --- 做空雷达逻辑 (V7.0 新增) ---
  let shortSignal = "⚪ 暂无机会 (趋势安全)";
  let shortColor = "bg-gray-50 text-gray-400";
  let shortBorder = "border-gray-200";
  let shortDetails = "当前未处于超买阶段，或大趋势尚未出现破位迹象。切勿逆势摸顶做空。";
  let shortAction = "观望";

  if (!selectedData.error) {
    // 1. 做多评分计算
    let rsiScore = selectedData.rsi <= 30 ? 50 : selectedData.rsi <= 35 ? 40 : selectedData.rsi <= 40 ? 20 : selectedData.rsi <= 50 ? 10 : 0;
    let trendScore = selectedData.isMacdDeadCross ? 0 : 20;
    if (selectedData.ma50 > selectedData.ma200) trendScore += 10;
    let vixScore = (vixPrice > 0 && vixPrice < 20) ? 20 : (vixPrice <= 30) ? 15 : (vixPrice <= 35) ? 10 : 5;
    score = rsiScore + trendScore + vixScore;
    if (selectedData.rsi >= 65) score = Math.min(score, 15);

    // 2. 状态判断
    if (selectedData.rsi < 35) {
      marketState = vixPrice > 35 ? "极度恐慌 (高波)" : "恐慌超卖 (黄金坑)";
      stateColor = "text-green-600 font-bold";
      positionAdv = score >= 80 ? "10% (单次满额)" : "5% (试探小仓位)";
    } else if (selectedData.rsi >= 65) {
      marketState = "市场过热 (切勿追高)";
      stateColor = "text-red-500 font-bold";
      positionAdv = "0% (准备做PMCC)";
    } else {
      marketState = "中性震荡 (耐心等待)";
      stateColor = "text-gray-600 font-bold";
      positionAdv = "0% (管住手)";
    }

    // 3. LEAPS 计算
    leapsStrike = Math.floor((selectedData.price * 0.8) / 5) * 5;
    const futureDate = new Date();
    futureDate.setFullYear(futureDate.getFullYear() + 2);
    leapsDateStr = `${futureDate.getFullYear()}年 ${futureDate.getMonth() + 1}月`;

    // 4. PMCC 参数
    const otmRatio = 1 + (selectedData.hv / 100) * 0.25; 
    pmccStrike = Math.ceil((selectedData.price * otmRatio) / 2.5) * 2.5; 
    const pmccDate = new Date();
    pmccDate.setDate(pmccDate.getDate() + 45); 
    pmccDateStr = `${pmccDate.getMonth() + 1}月${pmccDate.getDate()}日 (~45 DTE)`;

    if (score >= 70) {
      leapsRisk = "🟢 极佳盈亏比 (低险)"; strategyType = "买入单腿 LEAPS";
    } else if (selectedData.rsi < 35 && vixPrice > 35) {
      leapsRisk = "🟡 波动率杀跌 (中险)"; strategyType = "买入价差对冲高VIX";
    } else if (selectedData.rsi >= 65) {
      leapsRisk = "🔴 追高吃套风险 (高险)"; strategyType = "卖出虚值 Short Call";
    } else {
      leapsRisk = "⚪ 盈亏比平庸 (中性)"; strategyType = "无操作";
    }

    // =====================================
    // 🦅 做空雷达状态判定 (核心逻辑)
    // =====================================
    if (selectedData.rsi >= 70) {
      // 阶段1：正在超买中，弹簧拉到极致（但不建议立刻空，容易被逼空拉爆）
      shortSignal = "🟡 警报：超买极值 (列入做空观察名单)";
      shortColor = "bg-yellow-50 text-yellow-900";
      shortBorder = "border-yellow-400";
      shortDetails = `当前 RSI 达到 ${selectedData.rsi.toFixed(1)}，已进入极度超买区。随时可能出现回调！但目前趋势依然强势，请**继续观望**，等待均线或MACD破位后再扣动扳机。`;
      shortAction = "严禁做多，备好子弹等待右侧信号";
    } 
    else if (selectedData.wasOverboughtRecently && (selectedData.price < selectedData.ma20 || selectedData.isDailyMacdDeadCross)) {
      // 阶段2：近期曾超买，且今天价格跌破20日均线，或日线MACD高位死叉 -> 右侧确立！
      const reason = selectedData.price < selectedData.ma20 ? "跌破 20 日支撑均线" : "日线 MACD 高位死叉";
      shortSignal = "🚨 破位确认：猎杀时刻！(右侧做空触发)";
      shortColor = "bg-red-50 text-red-900";
      shortBorder = "border-red-500 shadow-red-200 shadow-lg";
      shortDetails = `前期已超买，且今日技术面确认【${reason}】。多头动能已衰竭，正式进入技术性回调周期！`;
      shortAction = "买入反向 ETF (如SQQQ) 或 60-90天到期平值 Put。赚15%即走！";
    }
  }

  const topCards =[
    { name: 'QQQ (纳指)', data: qqqData },
    { name: 'SPY (标普)', data: spyData },
    { name: 'SMH (半导体)', data: smhData }
  ];

  return (
    <main className="min-h-screen bg-gray-100 p-4 md:p-8 font-sans pb-16">
      <div className="max-w-5xl mx-auto space-y-6">
        
        {/* --- 顶部 Header --- */}
        <div>
          <h1 className="text-3xl font-black text-gray-900 tracking-tight">多空双杀量化中枢</h1>
          <p className="text-gray-500 text-sm mt-1">V7.0 LEAPS长多 + 回调做空狙击雷达</p>
        </div>

        {/* --- 第一区：大盘核心数据 --- */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          {topCards.map((item) => (
            <div key={item.name} className="bg-white p-4 rounded-xl shadow-sm border-l-4 border-blue-500">
              <h3 className="text-gray-500 text-xs font-semibold">{item.name}</h3>
              <p className="text-xl font-bold text-gray-900 my-1">${item.data.price.toFixed(2)}</p>
              <p className="text-xs font-medium text-gray-500 flex justify-between">
                <span>RSI:</span>
                <span className={item.data.rsi < 35 ? 'text-green-600 font-bold' : item.data.rsi > 65 ? 'text-red-500 font-bold' : ''}>
                  {item.data.rsi.toFixed(2)}
                </span>
              </p>
            </div>
          ))}
          <div className="bg-gray-900 p-4 rounded-xl shadow-sm border-l-4 border-red-500 text-white">
            <h3 className="text-gray-400 text-xs font-semibold">VIX (波动率)</h3>
            <p className={`text-xl font-bold my-1 ${vixPrice > 35 ? 'text-red-400' : 'text-green-400'}`}>
              {vixPrice.toFixed(2)}
            </p>
            <p className="text-xs font-medium opacity-80">
              {vixPrice > 35 ? '恐慌极值，适合卖期权' : '波动率健康'}
            </p>
          </div>
        </div>

        {/* --- 第二区：标的选择器 --- */}
        <div className="bg-white p-5 rounded-xl shadow-sm border border-gray-200">
          <form method="GET" action="/" className="flex flex-col md:flex-row md:items-end space-y-4 md:space-y-0 md:space-x-4">
            <div className="flex flex-col space-y-2 flex-1">
              <label className="font-bold text-gray-700 text-sm">🎯 基础白马池</label>
              <select name="ticker" defaultValue={rawSelect || 'QQQ'} className="border border-gray-300 rounded-lg px-4 py-2 font-medium focus:ring-2 focus:ring-blue-500 bg-gray-50">
                <option value="QQQ">QQQ (纳斯达克100)</option>
                <option value="SPY">SPY (标普500)</option>
                <option value="SMH">SMH (半导体ETF)</option>
              </select>
            </div>
            <div className="hidden md:flex text-gray-400 font-bold pb-2 text-sm">OR</div>
            <div className="flex flex-col space-y-2 flex-1">
              <label className="font-bold text-gray-700 text-sm">✍️ 精确打击 (输入代码)</label>
              <input type="text" name="customTicker" placeholder="e.g., TSLA, NVDA" defaultValue={rawCustom || ''} className="border border-gray-300 rounded-lg px-4 py-2 font-medium uppercase focus:ring-2 focus:ring-blue-500" />
            </div>
            <button type="submit" className="bg-black text-white px-8 py-2 rounded-lg font-bold hover:bg-gray-800 transition">执行分析</button>
          </form>
        </div>

        {!selectedData.error && (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            
            {/* --- 第三区：AI 交易决策 (占据左侧 2 列) --- */}
            <div className="lg:col-span-2 bg-white rounded-2xl shadow-md border border-gray-200 overflow-hidden">
              <div className={`px-6 py-5 flex justify-between items-center ${score >= 70 ? 'bg-green-600 text-white' : score >= 40 ? 'bg-gray-800 text-white' : 'bg-red-600 text-white'}`}>
                <div>
                  <p className="text-xs opacity-80 uppercase tracking-widest mb-1">长线做多主控面板</p>
                  <h2 className="text-3xl font-black">{selectedTicker} <span className="font-light text-2xl ml-2">| ${selectedData.price.toFixed(2)}</span></h2>
                </div>
                <div className="text-right flex flex-col items-end">
                  <div className="w-16 h-16 rounded-full border-4 border-white/30 flex items-center justify-center text-3xl font-black shadow-inner bg-black/20">
                    {score}
                  </div>
                  <p className="text-xs mt-1 font-medium opacity-90">做多评分</p>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-px bg-gray-100">
                <div className="bg-white p-6 flex flex-col justify-between">
                  <div>
                    <p className="text-xs text-gray-400 font-bold uppercase">做多资金调度</p>
                    <p className={`text-xl font-bold mt-1 ${score >= 60 ? 'text-blue-600' : 'text-gray-800'}`}>{positionAdv}</p>
                  </div>
                  <div className="flex items-center justify-between mt-3 pt-3 border-t border-gray-100">
                    <p className={`text-sm font-medium ${stateColor}`}>{marketState}</p>
                    <div className="bg-gray-50 px-2 py-1 rounded text-sm font-bold border border-gray-200 shadow-sm">
                      <span className="text-gray-500 mr-1">RSI:</span>
                      <span className={selectedData.rsi < 35 ? 'text-green-600' : selectedData.rsi > 65 ? 'text-red-500' : 'text-gray-800'}>
                        {selectedData.rsi.toFixed(2)}
                      </span>
                    </div>
                  </div>
                </div>
                <div className="bg-white p-6">
                  <p className="text-xs text-gray-400 font-bold uppercase">做多推荐 (LEAPS 买单)</p>
                  {score >= 60 ? (
                    <>
                      <p className="text-xl font-black text-gray-900 mt-1">{leapsDateStr}</p>
                      <p className="text-sm font-bold text-blue-600 mt-1">行权价 ≈ ${leapsStrike}</p>
                    </>
                  ) : (
                    <p className="text-lg font-bold text-gray-400 mt-1">当前不满足长线建仓条件</p>
                  )}
                </div>
              </div>
            </div>

            {/* --- 第四区：高级技术与策略 (占据右侧 1 列) --- */}
            <div className="space-y-6">
              
              <div className="bg-white p-5 rounded-2xl shadow-md border border-gray-200">
                <h3 className="text-sm font-black text-gray-800 border-b pb-2 mb-3">📈 趋势与波动 (Filter)</h3>
                <div className="space-y-3 text-sm">
                  <div className="flex justify-between">
                    <span className="text-gray-500">长线趋势 (MA200):</span>
                    <span className={`font-bold ${selectedData.price > selectedData.ma200 ? 'text-green-600' : 'text-red-500'}`}>
                      {selectedData.price > selectedData.ma200 ? '多头区间 (牛)' : '空头区间 (熊)'}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-gray-500">均线排列:</span>
                    <span className="font-bold text-gray-800">
                      {selectedData.ma50 > selectedData.ma200 ? '金叉状态' : '死叉状态'}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-gray-500">历史波动率 (HV):</span>
                    <span className="font-bold text-purple-600">{selectedData.hv.toFixed(1)}%</span>
                  </div>
                </div>
              </div>

              <div className="bg-gradient-to-br from-gray-900 to-gray-800 p-5 rounded-2xl shadow-md text-white">
                <h3 className="text-sm font-black text-blue-300 border-b border-gray-600 pb-2 mb-3">🧪 黄金坑回测 (近2年)</h3>
                <div className="text-center py-2">
                  <p className="text-xs text-gray-400">RSI&lt;35买入并持有6个月</p>
                  <p className="text-4xl font-black text-green-400 mt-1">
                    {selectedData.backtest.winRate}{selectedData.backtest.winRate !== "N/A" ? "%" : ""}
                  </p>
                  <p className="text-xs text-gray-300 mt-2">触发: {selectedData.backtest.signals} 次 | 获利: {selectedData.backtest.wins} 次</p>
                </div>
              </div>

            </div>
          </div>
        )}

        {/* --- 第五区：PMCC 对冲区 --- */}
        {!selectedData.error && (
          <div className="bg-white rounded-2xl shadow-md border border-gray-200 overflow-hidden">
            <div className="bg-yellow-50 px-6 py-3 border-b border-yellow-200 flex items-center">
              <span className="text-xl mr-2">🪙</span>
              <h3 className="font-bold text-yellow-900 text-sm">PMCC 对冲计算器 (持有多头时的防守降本)</h3>
            </div>
            <div className="p-5 flex justify-between items-center">
               <div className="text-sm">
                 <span className="text-gray-500 mr-2">建议卖出 Call：</span>
                 <span className="font-bold text-gray-900 mr-4">{pmccDateStr}</span>
                 <span className="font-bold text-blue-600">行权价 ≈ ${pmccStrike}</span>
               </div>
               <div className="text-xs text-gray-500">距现价缓冲空间：+{(((pmccStrike - selectedData.price)/selectedData.price)*100).toFixed(1)}%</div>
            </div>
          </div>
        )}

        {/* ============================================================== */}
        {/* 🦅 第六区：做空雷达 (V7.0 核心新增)                             */}
        {/* ============================================================== */}
        {!selectedData.error && (
          <div className={`mt-8 rounded-2xl border-l-8 overflow-hidden bg-white ${shortBorder} transition-all duration-300`}>
            <div className={`px-6 py-4 flex items-center border-b border-gray-100 ${shortColor}`}>
              <span className="text-3xl mr-3">🦅</span>
              <div>
                <h2 className="text-xl font-black tracking-tight">猎鹰做空雷达 (短线回调狙击)</h2>
                <p className="text-sm opacity-80 mt-0.5">右侧交易法则：不猜顶，只等趋势破位确认</p>
              </div>
            </div>
            
            <div className="p-6 md:p-8">
              <div className="flex flex-col md:flex-row justify-between items-start md:items-center">
                <div className="mb-4 md:mb-0">
                  <h3 className="text-2xl font-bold mb-2">{shortSignal}</h3>
                  <p className="text-gray-600 leading-relaxed max-w-2xl text-[15px]">
                    {shortDetails}
                  </p>
                </div>
                <div className="bg-gray-900 text-white px-5 py-3 rounded-lg text-center min-w-[200px]">
                  <p className="text-xs text-gray-400 uppercase tracking-wider mb-1">执行指令</p>
                  <p className="font-bold">{shortAction}</p>
                </div>
              </div>

              {/* 做空指标状态仪表 */}
              <div className="mt-6 pt-5 border-t border-gray-100 grid grid-cols-3 gap-4 text-center">
                 <div>
                   <p className="text-xs text-gray-400 mb-1">1. 超买蓄力 (近10日RSI&gt;70)</p>
                   <p className={`font-bold ${selectedData.wasOverboughtRecently ? 'text-red-500' : 'text-gray-400'}`}>
                     {selectedData.wasOverboughtRecently ? '⚠️ 已满足' : '未触发'}
                   </p>
                 </div>
                 <div>
                   <p className="text-xs text-gray-400 mb-1">2. 均线破位 (跌破MA20: ${selectedData.ma20.toFixed(2)})</p>
                   <p className={`font-bold ${selectedData.price < selectedData.ma20 ? 'text-red-500' : 'text-gray-400'}`}>
                     {selectedData.price < selectedData.ma20 ? '🚨 已破位' : '安全上方'}
                   </p>
                 </div>
                 <div>
                   <p className="text-xs text-gray-400 mb-1">3. 动能破位 (日线MACD死叉)</p>
                   <p className={`font-bold ${selectedData.isDailyMacdDeadCross ? 'text-red-500' : 'text-gray-400'}`}>
                     {selectedData.isDailyMacdDeadCross ? '🚨 已死叉' : '金叉运行'}
                   </p>
                 </div>
              </div>
            </div>
          </div>
        )}

        {selectedData.error && (
          <div className="p-6 bg-red-100 text-red-800 rounded-xl shadow font-bold text-center">
            ❌ 数据提取失败，请检查输入的股票代码是否正确。
          </div>
        )}

      </div>
    </main>
  );
}