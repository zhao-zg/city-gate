(function () {
  'use strict';

  var APP_LABELS = {
    all: '全部应用',
    bible: '圣经 Bible',
    cx: '晨读 CX',
    books: '书报 Books',
    sg: '诗歌 Hymn'
  };
  var APP_SHORT = { bible: '圣经', cx: '晨读', books: '书报', sg: '诗歌' };
  var PLATFORM_LABELS = { android: 'Android App', pwa: 'PWA', web: 'Web' };
  var ID_SOURCE_LABELS = { android_id: 'Android ID', uuid: '本地 UUID' };
  var WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];
  var SERIES = [
    { key: 'active', label: '活跃设备', color: 'active' },
    { key: 'new', label: '新增设备', color: 'new' },
    { key: 'wau', label: '7 日活跃', color: 'wau' },
    { key: 'mau', label: '30 日活跃', color: 'mau' }
  ];
  var ERROR_TEXT = {
    'admin not configured': '后台尚未配置管理员密钥，请先设置 Worker secrets。',
    'invalid credentials': '账号或密码错误。',
    'too many attempts': '尝试次数过多，请稍后再试。',
    'invalid origin': '请求来源无效，请刷新页面后重试。',
    'unauthorized': '登录已过期，请重新登录。',
    'storage unavailable': '存储暂不可用，请稍后重试。',
    'invalid app': '应用筛选参数无效。',
    'invalid days': '时间范围参数无效。',
    'internal error': '后台统计查询出错，请稍后重试。',
    'invalid JSON': '请求格式无效。',
    'payload too large': '请求内容过大。',
    'method not allowed': '请求方法不受支持。',
    'not found': '接口不存在。'
  };

  var state = {
    app: 'all',
    days: 30,
    username: '',
    requestSeq: 0,
    data: null
  };
  var els = {};

  function byId(id) {
    return document.getElementById(id);
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clear(node) {
    if (node) node.textContent = '';
  }

  function appendAll(parent, children) {
    for (var i = 0; i < children.length; i++) parent.appendChild(children[i]);
    return parent;
  }

  function numberOrZero(value) {
    var n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }

  function formatInt(value) {
    return numberOrZero(value).toLocaleString('zh-CN');
  }

  function formatPercent(rate) {
    if (rate === null || rate === undefined) return '—';
    var n = Number(rate);
    if (!Number.isFinite(n)) return '—';
    return (n * 100).toFixed(1) + '%';
  }

  function formatDuration(ms) {
    var n = numberOrZero(ms);
    if (n <= 0) return '0 分钟';
    if (n < 60000) return (n / 1000).toFixed(n < 10000 ? 1 : 0) + ' 秒';
    if (n < 3600000) return (n / 60000).toFixed(1) + ' 分钟';
    if (n < 86400000) return (n / 3600000).toFixed(1) + ' 小时';
    return (n / 86400000).toFixed(1) + ' 天';
  }

  function pad2(value) {
    return String(value).padStart(2, '0');
  }

  function formatDateTime(value) {
    if (!value) return '';
    var date = new Date(Number(value));
    if (Number.isNaN(date.getTime())) return '';
    return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate())
      + ' ' + pad2(date.getHours()) + ':' + pad2(date.getMinutes()) + ':' + pad2(date.getSeconds());
  }

  function errorText(code, status) {
    if (code && ERROR_TEXT[code]) return ERROR_TEXT[code];
    if (status === 401) return ERROR_TEXT.unauthorized;
    if (status === 403) return ERROR_TEXT['invalid origin'];
    if (status === 429) return ERROR_TEXT['too many attempts'];
    if (status === 503) return ERROR_TEXT['storage unavailable'];
    return code ? String(code) : '请求失败（HTTP ' + (status || '未知') + '）';
  }

  function parseJsonResponse(response) {
    return response.text().then(function (text) {
      var body = {};
      if (text) {
        try {
          body = JSON.parse(text);
        } catch (e) {
          body = {};
        }
      }
      if (!response.ok) {
        var error = new Error(errorText(body && body.error, response.status));
        error.status = response.status;
        error.code = body && body.error;
        throw error;
      }
      return body;
    });
  }

  function requestJson(url, options) {
    var opts = options || {};
    opts.credentials = 'same-origin';
    opts.cache = 'no-store';
    opts.headers = opts.headers || {};
    if (!opts.headers.Accept) opts.headers.Accept = 'application/json';
    return fetch(url, opts)
      .then(parseJsonResponse)
      .catch(function (error) {
        if (error && error.status) throw error;
        var wrapped = new Error('无法连接后台，请检查网络后重试。');
        wrapped.cause = error;
        throw wrapped;
      });
  }

  function setBusy(busy) {
    els.appView.classList.toggle('is-loading', busy);
    els.appView.setAttribute('aria-busy', busy ? 'true' : 'false');
    els.refreshButton.disabled = busy;
    els.filterApp.disabled = busy;
    els.filterDays.disabled = busy;
  }

  function setBanner(message, kind) {
    els.banner.hidden = !message;
    els.banner.className = 'banner' + (kind === 'error' ? ' error' : '');
    els.banner.textContent = message || '';
  }

  function redirectToLogin(reason) {
    window.location.replace('./login' + (reason ? '?error=' + encodeURIComponent(reason) : ''));
  }

  function showApp() {
    if (els.loadingView) els.loadingView.hidden = true;
    els.appView.hidden = false;
    setBusy(false);
  }

  function showBootError(message) {
    els.bootError.hidden = false;
    els.bootError.textContent = message;
  }

  function updateExportLink() {
    els.exportLink.href = '/admin/api/export?app=' + encodeURIComponent(state.app)
      + '&days=' + encodeURIComponent(String(state.days));
  }

  function getAppLabel(app) {
    return APP_SHORT[app] || APP_LABELS[app] || app;
  }

  function renderCards(cards) {
    clear(els.overviewCards);
    var items = [
      {
        label: '总设备数',
        value: formatInt(cards.total_devices),
        sub: '30 日沉默率 ' + formatPercent(cards.silent_30d_rate)
      },
      {
        label: '今日活跃',
        value: formatInt(cards.today_active),
        sub: '今日活跃率 ' + formatPercent(cards.active_rate_today),
        accent: true
      },
      {
        label: '近 7 日活跃',
        value: formatInt(cards.active_7d),
        sub: '7 日活跃率 ' + formatPercent(cards.active_rate_7d)
      },
      {
        label: '近 30 日活跃',
        value: formatInt(cards.active_30d),
        sub: '30 日活跃率 ' + formatPercent(cards.active_rate_30d)
      },
      {
        label: '今日新增',
        value: formatInt(cards.new_today),
        sub: '近 7 日新增 ' + formatInt(cards.new_7d)
      },
      {
        label: '近 30 日新增',
        value: formatInt(cards.new_30d),
        sub: '首次上报设备数'
      },
      {
        label: '日均活跃时长',
        value: formatDuration(cards.avg_daily_active_ms),
        sub: '按活跃设备日平均'
      },
      {
        label: '平均单次使用',
        value: formatDuration(cards.avg_session_ms),
        sub: '会话数 ' + formatInt(cards.total_sessions)
      },
      {
        label: '累计使用时长',
        value: formatDuration(cards.total_active_ms),
        sub: '活跃设备日 ' + formatInt(cards.active_device_days)
      }
    ];
    items.forEach(function (item) {
      var card = el('article', 'metric-card' + (item.accent ? ' accent' : ''));
      card.appendChild(el('div', 'metric-label', item.label));
      card.appendChild(el('div', 'metric-value', item.value));
      card.appendChild(el('div', 'metric-sub', item.sub));
      els.overviewCards.appendChild(card);
    });
  }

  function renderLegend() {
    clear(els.dailyLegend);
    SERIES.forEach(function (series) {
      var item = el('span', 'legend-item');
      item.appendChild(el('span', 'legend-dot legend-' + series.color));
      item.appendChild(document.createTextNode(series.label));
      els.dailyLegend.appendChild(item);
    });
  }

  function niceStep(raw) {
    if (raw <= 1) return 1;
    var power = Math.pow(10, Math.floor(Math.log10(raw)));
    var fraction = raw / power;
    var nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10;
    return nice * power;
  }

  var SVG_NS = 'http://www.w3.org/2000/svg';

  function svgEl(tag, className, text) {
    var node = document.createElementNS(SVG_NS, tag);
    if (className) node.setAttribute('class', className);
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function renderLineChart(series) {
    clear(els.dailyChart);
    if (!Array.isArray(series) || !series.length) {
      els.dailyChart.appendChild(el('p', 'muted', '暂无趋势数据'));
      return;
    }
    var containerWidth = els.dailyChart ? els.dailyChart.clientWidth : 0;
    var width = Math.max(320, Math.min(900, Math.floor(containerWidth || 860)));
    var compact = width < 520;
    var height = compact ? 232 : 300;
    var left = compact ? 38 : 48;
    var right = compact ? 8 : 14;
    var top = compact ? 14 : 16;
    var bottom = compact ? 28 : 36;
    var plotWidth = width - left - right;
    var plotHeight = height - top - bottom;

    var maxValue = 0;
    series.forEach(function (row) {
      SERIES.forEach(function (item) {
        var value = numberOrZero(row[item.key]);
        if (value > maxValue) maxValue = value;
      });
    });

    var step = maxValue > 4 ? niceStep(maxValue / 4) : 1;
    var maxY = step * 4;
    var svg = svgEl('svg');
    svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', '活跃设备、新增设备、7 日活跃与 30 日活跃每日趋势图');
    var title = svgEl('title', null, '每日趋势（' + series[0].day + ' 至 ' + series[series.length - 1].day + '）');
    svg.appendChild(title);

    function yOf(value) {
      return top + plotHeight - (value / maxY) * plotHeight;
    }

    for (var tick = 0; tick <= 4; tick++) {
      var value = tick * step;
      var y = yOf(value);
      var line = svgEl('line', 'grid-line');
      line.setAttribute('x1', left);
      line.setAttribute('x2', width - right);
      line.setAttribute('y1', y);
      line.setAttribute('y2', y);
      svg.appendChild(line);
      var label = svgEl('text', 'axis-label', value);
      label.setAttribute('x', left - 9);
      label.setAttribute('y', y + 4);
      label.setAttribute('text-anchor', 'end');
      svg.appendChild(label);
    }

    var count = series.length;
    var indices = [];
    var maxLabels = width < 420 ? 4 : (width < 620 ? 5 : 7);
    if (count <= maxLabels) {
      for (var all = 0; all < count; all++) indices.push(all);
    } else {
      var every = Math.ceil(count / maxLabels);
      for (var i = 0; i < count; i += every) indices.push(i);
      var last = count - 1;
      if (indices[indices.length - 1] !== last) {
        if (last - indices[indices.length - 1] < every * 0.6) indices.pop();
        indices.push(last);
      }
    }

    function xOf(index) {
      if (count === 1) return left + plotWidth / 2;
      return left + (index / (count - 1)) * plotWidth;
    }

    indices.forEach(function (index) {
      var x = xOf(index);
      var anchor = count === 1 ? 'middle' : (index === 0 ? 'start' : (index === count - 1 ? 'end' : 'middle'));
      var xLabel = svgEl('text', 'axis-label', series[index].day.slice(5));
      xLabel.setAttribute('x', x);
      xLabel.setAttribute('y', height - 12);
      xLabel.setAttribute('text-anchor', anchor);
      svg.appendChild(xLabel);
    });

    SERIES.forEach(function (item) {
      var points = [];
      series.forEach(function (row, index) {
        points.push(xOf(index) + ',' + yOf(numberOrZero(row[item.key])).toFixed(2));
      });
      if (points.length > 1) {
        var line = svgEl('polyline', 'series-line series-' + item.color);
        line.setAttribute('points', points.join(' '));
        svg.appendChild(line);
      }
      series.forEach(function (row, index) {
        var dot = svgEl('circle', 'series-dot series-' + item.color);
        dot.setAttribute('cx', xOf(index).toFixed(2));
        dot.setAttribute('cy', yOf(numberOrZero(row[item.key])).toFixed(2));
        dot.setAttribute('r', count <= 31 ? 2.4 : 1.6);
        var pointTitle = svgEl('title', null, row.day + ' ' + item.label + '：' + formatInt(row[item.key]));
        dot.appendChild(pointTitle);
        svg.appendChild(dot);
      });
    });

    els.dailyChart.appendChild(svg);
  }

  function renderDaily(series) {
    renderLegend();
    renderLineChart(series);
    clear(els.dailyTableBody);
    if (!Array.isArray(series) || !series.length) {
      var emptyRow = el('tr');
      var emptyCell = el('td', 'empty-cell', '暂无每日数据');
      emptyCell.colSpan = 8;
      emptyRow.appendChild(emptyCell);
      els.dailyTableBody.appendChild(emptyRow);
      return;
    }
    series.slice().reverse().forEach(function (row) {
      var tr = el('tr');
      appendAll(tr, [
        el('td', null, row.day),
        el('td', null, formatInt(row.active)),
        el('td', null, formatInt(row.new)),
        el('td', null, formatInt(row.wau)),
        el('td', null, formatInt(row.mau)),
        el('td', null, formatInt(row.active_days)),
        el('td', null, formatDuration(row.active_ms)),
        el('td', null, formatInt(row.sessions))
      ]);
      els.dailyTableBody.appendChild(tr);
    });
  }

  function retentionRateText(retained, size, eligible) {
    if (eligible === false) return '未到期';
    if (!size) return '—';
    return formatInt(retained) + ' / ' + formatInt(size) + ' · ' + formatPercent(numberOrZero(retained) / size);
  }

  function renderRetention(retention, cohortData) {
    clear(els.retentionCards);
    var defs = [
      { key: 'd1', label: '次日留存（D1）' },
      { key: 'd7', label: '7 日留存（D7）' },
      { key: 'd30', label: '30 日留存（D30）' }
    ];
    defs.forEach(function (def) {
      var item = retention && retention[def.key] ? retention[def.key] : {};
      var card = el('article', 'metric-card');
      card.appendChild(el('div', 'metric-label', def.label));
      card.appendChild(el('div', 'metric-value', formatPercent(item.rate)));
      card.appendChild(el('div', 'metric-sub',
        '留存 ' + formatInt(item.retained) + ' / cohort ' + formatInt(item.cohort_size)));
      els.retentionCards.appendChild(card);
    });

    clear(els.retentionTableBody);
    var cohorts = cohortData && Array.isArray(cohortData.cohorts) ? cohortData.cohorts : [];
    if (!cohorts.length) {
      var emptyRow = el('tr');
      var emptyCell = el('td', 'empty-cell', '暂无到期 cohort 数据');
      emptyCell.colSpan = 5;
      emptyRow.appendChild(emptyCell);
      els.retentionTableBody.appendChild(emptyRow);
      return;
    }
    cohorts.forEach(function (row) {
      var size = numberOrZero(row.size);
      var eligible = row.eligible || {};
      var tr = el('tr');
      appendAll(tr, [
        el('td', null, row.cohort_day),
        el('td', null, formatInt(size)),
        el('td', null, retentionRateText(row.d1, size, eligible.d1)),
        el('td', null, retentionRateText(row.d7, size, eligible.d7)),
        el('td', null, retentionRateText(row.d30, size, eligible.d30))
      ]);
      els.retentionTableBody.appendChild(tr);
    });
  }

  function renderCompare(compare) {
    clear(els.compareTableBody);
    if (!Array.isArray(compare) || !compare.length) {
      var emptyRow = el('tr');
      var emptyCell = el('td', 'empty-cell', '暂无对比数据');
      emptyCell.colSpan = 9;
      emptyRow.appendChild(emptyCell);
      els.compareTableBody.appendChild(emptyRow);
      return;
    }
    compare.forEach(function (row) {
      var tr = el('tr');
      appendAll(tr, [
        el('td', null, getAppLabel(row.app)),
        el('td', null, formatInt(row.total_devices)),
        el('td', null, formatInt(row.today_active)),
        el('td', null, formatInt(row.active_7d)),
        el('td', null, formatInt(row.active_30d)),
        el('td', null, formatInt(row.new_30d)),
        el('td', null, formatDuration(row.avg_daily_active_ms)),
        el('td', null, formatDuration(row.avg_session_ms)),
        el('td', null, formatInt(row.total_sessions))
      ]);
      els.compareTableBody.appendChild(tr);
    });
  }

  function renderBars(container, items, className) {
    clear(container);
    var max = 0;
    items.forEach(function (item) {
      if (item.count > max) max = item.count;
    });
    if (max <= 0) max = 1;
    var grid = el('div', 'bars-grid ' + className);
    items.forEach(function (item) {
      var wrap = el('div', 'bar-item');
      wrap.title = item.title;
      var value = el('div', 'bar-value', item.count > 0 ? formatInt(item.count) : '');
      var track = el('div', 'bar-track');
      var fill = el('div', 'bar-fill');
      fill.style.height = ((item.count / max) * 100) + '%';
      track.appendChild(fill);
      var label = el('div', 'bar-label', item.label);
      appendAll(wrap, [value, track, label]);
      grid.appendChild(wrap);
    });
    container.appendChild(grid);
  }

  function renderTimeDistribution(hours, weekdays) {
    var hourMap = {};
    (Array.isArray(hours) ? hours : []).forEach(function (row) {
      hourMap[numberOrZero(row.hour)] = numberOrZero(row.count);
    });
    var hourItems = [];
    for (var h = 0; h < 24; h++) {
      var hCount = hourMap[h] || 0;
      hourItems.push({ label: String(h), count: hCount, title: h + ' 时：' + formatInt(hCount) + ' 台' });
    }
    renderBars(els.hoursChart, hourItems, 'hours');

    var dayMap = {};
    (Array.isArray(weekdays) ? weekdays : []).forEach(function (row) {
      dayMap[numberOrZero(row.weekday)] = numberOrZero(row.count);
    });
    var dayItems = [];
    for (var d = 0; d < 7; d++) {
      var dCount = dayMap[d] || 0;
      dayItems.push({
        label: WEEKDAYS[d],
        count: dCount,
        title: '周' + WEEKDAYS[d] + '：' + formatInt(dCount) + ' 台'
      });
    }
    renderBars(els.weekdaysChart, dayItems, 'weekdays');
  }

  function labeledItem(value) {
    return String(value === null || value === undefined ? '' : value).trim();
  }

  function setUpdatedText(overview) {
    if (!overview) return;
    var generated = formatDateTime(overview.generated_at);
    var lastReport = overview.last_report_at
      ? formatDateTime(overview.last_report_at)
      : '暂无上报';
    els.updatedAt.hidden = false;
    els.updatedAt.textContent = '数据生成于 ' + generated + ' · 最近一次上报 ' + lastReport;
  }

  function platformText(value) {
    var key = labeledItem(value);
    return PLATFORM_LABELS[key] || key || '未知';
  }

  function breakdownSections() {
    return [
      {
        key: 'session_durations',
        title: '单次使用时长分布',
        note: '前台使用 + 后台朗读',
        wide: true
      },
      {
        key: 'versions_all',
        title: '版本结构（全部设备）',
        note: '最近一次上报的版本'
      },
      {
        key: 'versions_active',
        title: '活跃版本',
        note: '版本 × 平台',
        transform: function (row) {
          return {
            label: labeledItem(row.version) + ' · ' + platformText(row.platform),
            count: row.active
          };
        }
      },
      {
        key: 'platforms',
        title: '平台结构（全部设备）',
        note: 'Android 原生 / PWA / Web',
        transform: function (row) {
          return { label: platformText(row.label), count: row.count };
        }
      },
      {
        key: 'platforms_active',
        title: '活跃平台',
        note: '近 ' + state.days + ' 天',
        transform: function (row) {
          return { label: platformText(row.label), count: row.count };
        }
      },
      {
        key: 'os_versions',
        title: '系统版本',
        note: '系统名称 + 版本'
      },
      {
        key: 'webview_versions',
        title: 'WebView 版本',
        note: 'Android WebView'
      },
      {
        key: 'manufacturers',
        title: '设备厂商',
        note: '设备数'
      },
      {
        key: 'models',
        title: '设备型号',
        note: '设备数'
      },
      {
        key: 'screens',
        title: '屏幕分辨率',
        note: '逻辑像素'
      },
      {
        key: 'id_sources',
        title: '设备标识来源',
        note: 'Android ID / 本地 UUID',
        transform: function (row) {
          return {
            label: ID_SOURCE_LABELS[row.label] || labeledItem(row.label),
            count: row.count
          };
        }
      },
      {
        key: 'locales',
        title: '系统 Locale',
        note: '语言区域'
      },
      {
        key: 'languages',
        title: '界面语言',
        note: '设备当前语言'
      },
      {
        key: 'timezones',
        title: '时区',
        note: '设备时区'
      },
      {
        key: 'networks',
        title: '网络类型',
        note: '上报时的网络'
      },
      {
        key: 'proxy',
        title: '代理使用',
        note: '依据请求头与转发链识别，仅供参考'
      },
      {
        key: 'original_ips',
        title: '原 IP 分布',
        note: '每设备最近一次上报；代理时取转发链原 IP',
        wide: true
      },
      {
        key: 'client_ipv4s',
        title: '客户端上报 IPv4',
        note: '客户端自行探测并上报的 IPv4，仅作参考，可能被伪造',
        wide: true
      },
      {
        key: 'geo_locations',
        title: '地区构成（国家 · 省 · 市）',
        note: '国内 IPv4/精细 IPv6 走离线 ip2region，其余以 Cloudflare 兜底；中英文省市名已合并',
        wide: true
      },
      {
        key: 'geo_sources',
        title: '地区数据来源',
        note: 'ip2region 国内库 / Cloudflare 兜底',
        transform: function (row) {
          var label = row.label || '未知';
          if (label === 'ip2region') label = 'ip2region（国内库）';
          else if (label === 'cf') label = 'Cloudflare 兜底';
          return { label: label, count: row.count };
        }
      },
      {
        key: 'countries',
        title: '国家 / 地区分布',
        note: '总数 / 期末活跃；优先离线库，缺省回退 Cloudflare',
        wide: true
      },
      {
        key: 'regions',
        title: '省 / 州分布',
        note: '总数 / 期末活跃'
      },
      {
        key: 'cities',
        title: '城市分布',
        note: '总数 / 期末活跃'
      }
    ];
  }

  function renderRankList(items, options) {
    if (!items.length) return el('p', 'rank-empty', '暂无数据');
    var max = 0;
    items.forEach(function (item) {
      if (item.count > max) max = item.count;
    });
    if (max <= 0) max = 1;
    var list = el('div', 'rank-list');
    items.forEach(function (item) {
      var row = el('div', 'rank-row');
      var head = el('div', 'rank-head');
      var label = el('span', 'rank-label', item.label || '未知');
      label.title = item.label || '未知';
      var count = el('span', 'rank-count');
      count.appendChild(el('b', null, formatInt(item.count)));
      if (options && options.showActive && item.active !== undefined) {
        count.appendChild(el('span', 'rank-active', '活跃 ' + formatInt(item.active)));
      }
      head.appendChild(label);
      head.appendChild(count);
      row.appendChild(head);
      var bar = el('div', 'rank-bar');
      var fill = el('div', 'rank-fill');
      fill.style.width = ((item.count / max) * 100) + '%';
      bar.appendChild(fill);
      row.appendChild(bar);
      list.appendChild(row);
    });
    return list;
  }

  function renderBreakdown(breakdown) {
    clear(els.breakdownGrid);
    var sections = breakdownSections();
    sections.forEach(function (definition) {
      var raw = breakdown && Array.isArray(breakdown[definition.key]) ? breakdown[definition.key] : [];
      var items = raw.map(function (row) {
        if (definition.transform) {
          var transformed = definition.transform(row);
          if (row.active !== undefined) transformed.active = row.active;
          return transformed;
        }
        return { label: row.label, count: row.count, active: row.active };
      });
      var block = el('section', 'breakdown-block' + (definition.wide ? ' wide' : ''));
      var head = el('div', 'breakdown-title');
      head.appendChild(el('h3', null, definition.title));
      head.appendChild(el('span', null, definition.note));
      block.appendChild(head);
      block.appendChild(renderRankList(items, {
        showActive: definition.key === 'countries' || definition.key === 'regions' || definition.key === 'cities'
      }));
      els.breakdownGrid.appendChild(block);
    });
  }

  function renderAll() {
    if (!state.data) return;
    var overview = state.data.overview || {};
    var breakdown = state.data.breakdown || {};
    var cards = overview.cards || {};
    var filters = overview.filters || {};
    var series = Array.isArray(overview.series) ? overview.series : [];

    els.rangeNote.textContent = getAppLabel(filters.app || state.app)
      + ' · 近 ' + (filters.days || state.days) + ' 天 · 统计日 ' + (filters.today || '')
      + '（' + (filters.from_day || '') + ' 至 ' + (filters.today || '') + '）';
    setUpdatedText(overview);

    renderCards(cards);
    renderDaily(series);
    renderRetention(cards.retention, { cohorts: overview.retention_cohorts || [] });
    renderCompare(overview.compare);
    renderTimeDistribution(overview.hours, overview.weekdays);
    renderBreakdown(breakdown);
    renderHot(overview.hot);
  }

  function renderHot(hot) {
    clear(els.hotCards);
    clear(els.hotAppBody);
    clear(els.hotShellVersions);
    clear(els.hotContentVersions);
    var data = hot && typeof hot === 'object' ? hot : {};
    var summary = data.summary || {};
    var cards = [
      { label: '有热更活动设备', value: formatInt(summary.devices), sub: '所选时间范围内上报过热更状态' },
      { label: '待确认升级设备', value: formatInt(summary.pending_devices), sub: '安装后尚未完成启动确认' },
      { label: '内容检查', value: formatInt(summary.content_checks), sub: '更新 ' + formatInt(summary.content_updates) + ' · 失败 ' + formatInt(summary.content_failures) },
      { label: '壳检查', value: formatInt(summary.shell_checks), sub: '安装 ' + formatInt(summary.shell_installs) + ' · 失败 ' + formatInt(summary.shell_failures) },
      { label: '壳回退', value: formatInt(summary.shell_rollbacks), sub: '最近上报 ' + formatDateTime(summary.last_report_at) }
    ];
    cards.forEach(function (item) {
      var card = el('article', 'metric-card');
      card.appendChild(el('div', 'metric-label', item.label));
      card.appendChild(el('div', 'metric-value', item.value));
      card.appendChild(el('div', 'metric-sub', item.sub));
      els.hotCards.appendChild(card);
    });

    var apps = Array.isArray(data.by_app) ? data.by_app : [];
    if (!apps.length) {
      var emptyRow = el('tr');
      var emptyCell = el('td', 'empty-cell', '暂无热更上报数据');
      emptyCell.colSpan = 10;
      emptyRow.appendChild(emptyCell);
      els.hotAppBody.appendChild(emptyRow);
    } else {
      apps.forEach(function (row) {
        var tr = el('tr');
        appendAll(tr, [
          el('td', null, getAppLabel(row.app)),
          el('td', null, formatInt(row.devices)),
          el('td', null, formatInt(row.content_checks)),
          el('td', null, formatInt(row.content_updates)),
          el('td', null, formatInt(row.content_failures)),
          el('td', null, formatInt(row.shell_checks)),
          el('td', null, formatInt(row.shell_installs)),
          el('td', null, formatInt(row.shell_failures)),
          el('td', null, formatInt(row.shell_rollbacks)),
          el('td', null, formatInt(row.pending_devices))
        ]);
        els.hotAppBody.appendChild(tr);
      });
    }

    function renderVersionRows(tbody, rows, versionKey) {
      var list = Array.isArray(rows) ? rows : [];
      if (!list.length) {
        var tr = el('tr');
        var td = el('td', 'empty-cell', '暂无版本数据');
        td.colSpan = 3;
        tr.appendChild(td);
        tbody.appendChild(tr);
        return;
      }
      list.forEach(function (row) {
        var tr = el('tr');
        appendAll(tr, [
          el('td', null, getAppLabel(row.app)),
          el('td', null, row[versionKey] || '—'),
          el('td', null, formatInt(row.devices))
        ]);
        tbody.appendChild(tr);
      });
    }
    renderVersionRows(els.hotShellVersions, data.shell_versions, 'shell_version');
    renderVersionRows(els.hotContentVersions, data.content_versions, 'content_version');
  }

  function loadDashboard(forceRefresh) {
    var seq = ++state.requestSeq;
    var query = '?app=' + encodeURIComponent(state.app) + '&days=' + encodeURIComponent(String(state.days))
      + (forceRefresh === true ? '&refresh=1' : '');
    setBanner('');
    setBusy(true);
    if (state.data) els.updatedAt.textContent = '正在加载数据…';

    Promise.all([
      requestJson('/admin/api/overview' + query),
      requestJson('/admin/api/breakdown' + query)
    ]).then(function (results) {
      if (seq !== state.requestSeq) return;
      state.data = {
        overview: results[0],
        breakdown: results[1]
      };
      setBusy(false);
      renderAll();
    }).catch(function (error) {
      if (seq !== state.requestSeq) return;
      setBusy(false);
      if (error && error.status === 401) {
        state.data = null;
        redirectToLogin('expired');
        return;
      }
      if (state.data) setUpdatedText(state.data.overview);
      setBanner(error && error.message ? error.message : '加载失败，请稍后重试。', 'error');
    });
  }

  function handleLogout() {
    els.logoutButton.disabled = true;
    requestJson('/admin/api/logout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    }).then(function () {
      state.username = '';
      els.sessionUser.textContent = '';
      redirectToLogin('');
    }).catch(function (error) {
      setBanner(error && error.message ? error.message : '退出失败，请重试。', 'error');
    }).then(function () {
      els.logoutButton.disabled = false;
    });
  }

  function handleFilterChange() {
    state.app = els.filterApp.value;
    state.days = Number(els.filterDays.value) || 30;
    updateExportLink();
    loadDashboard();
  }

  function init() {
    els.loadingView = byId('loading-view');
    els.appView = byId('app-view');
    els.sessionUser = byId('session-user');
    els.logoutButton = byId('logout-button');
    els.banner = byId('banner');
    els.updatedAt = byId('updated-at');
    els.rangeNote = byId('range-note');
    els.overviewCards = byId('overview-cards');
    els.dailyLegend = byId('daily-legend');
    els.dailyChart = byId('daily-chart');
    els.dailyTableBody = byId('daily-table-body');
    els.retentionCards = byId('retention-cards');
    els.retentionTableBody = byId('retention-table-body');
    els.compareTableBody = byId('compare-table-body');
    els.hotCards = byId('hot-cards');
    els.hotAppBody = byId('hot-app-body');
    els.hotShellVersions = byId('hot-shell-versions');
    els.hotContentVersions = byId('hot-content-versions');
    els.hoursChart = byId('hours-chart');
    els.weekdaysChart = byId('weekdays-chart');
    els.breakdownGrid = byId('breakdown-grid');
    els.filterApp = byId('filter-app');
    els.filterDays = byId('filter-days');
    els.refreshButton = byId('refresh-button');
    els.exportLink = byId('export-link');
    els.bootError = byId('boot-error');

    els.filterApp.value = state.app;
    els.filterDays.value = String(state.days);
    updateExportLink();

    els.logoutButton.addEventListener('click', handleLogout);
    els.filterApp.addEventListener('change', handleFilterChange);
    els.filterDays.addEventListener('change', handleFilterChange);
    els.refreshButton.addEventListener('click', function () {
      loadDashboard(true);
    });

    var resizeTimer = null;
    window.addEventListener('resize', function () {
      if (!state.data || !state.data.overview) return;
      if (resizeTimer !== null) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(function () {
        resizeTimer = null;
        if (state.data && state.data.overview) {
          renderLineChart(state.data.overview.series || []);
        }
      }, 120);
    });

    requestJson('/admin/api/me').then(function (data) {
      state.username = data.username || '';
      els.sessionUser.textContent = state.username ? '管理员：' + state.username : '';
      showApp();
      loadDashboard();
    }).catch(function (error) {
      if (error && error.status === 401) {
        redirectToLogin('expired');
        return;
      }
      if (error && error.code === 'admin not configured') {
        redirectToLogin('not-configured');
        return;
      }
      showApp();
      showBootError(error && error.message ? error.message : '后台初始化失败。');
    });
  }

  init();
}());
