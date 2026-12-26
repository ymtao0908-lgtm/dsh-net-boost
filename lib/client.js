// Browser half of dsh-net-boost: the Plugins-page card.
//
// The card talks only to the host routes and never touches ~/.gitconfig or
// git itself:
//   GET  /plugins/dsh-net-boost/status  -> git version, the active rewrite,
//                                          the last probe/apply results
//   POST /plugins/dsh-net-boost/probe   -> measure every mirror now
//   POST /plugins/dsh-net-boost/apply   -> apply one mirror (whitelisted by id)
//   POST /plugins/dsh-net-boost/revert  -> remove the acceleration rewrite
//
// Hand-written in the lazy-CJS bundle protocol (window.__ModuleLoader__.load
// with a factory returning cordis-plugin exports), so there is no build step.
// Only `react` is required: the optional `slots` client service rides its own
// scoped inject, so if it is missing this card simply does not mount.
window.__ModuleLoader__.load({
  id: 'dsh-net-boost',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    var PACKAGE_NAME = 'dsh-net-boost';
    var STATUS_URL = '/plugins/dsh-net-boost/status';
    var PROBE_URL = '/plugins/dsh-net-boost/probe';
    var APPLY_URL = '/plugins/dsh-net-boost/apply';
    var REVERT_URL = '/plugins/dsh-net-boost/revert';

    var TEXT = {
      title: 'GitHub 加速',
      subtitle: '本机 github.com 的 TLS 握手会被间歇性黑洞，直连预检要 21-35 秒；Harness 给每次 GitHub 插件安装只留 5 秒，所以 github: 插件根本装不上。这个卡片用宿主自己那句预检命令挑一个每轮都过 5 秒的镜像，再用一次真实 git clone 复核 —— 有的镜像能过预检却把 clone 重定向到广告站。',
      refresh: '刷新',
      probe: '测量镜像',
      probing: '正在逐轮测量…',
      apply: '应用',
      applyRecommended: '应用推荐镜像',
      revert: '还原为直连',
      never: '还没测量过。点「测量镜像」会并行测 10 个镜像，每个 3 轮。',
      budget: '预算',
      rounds: '轮数',
      gitMissing: '找不到 git —— 只有只读状态，无法测量或改写配置。',
      active: '当前生效',
      none: '无（直连）',
      recommended: '推荐',
      result: '结果',
      pass: '全部通过',
      fail: '不可用',
      slow: '超预算（仍可用）',
      broken: '预检过、clone 坏',
      worst: '最慢',
      best: '最快',
      mean: '平均',
      cloneCheck: 'clone',
      error: '错误',
      noRecommendation: '没有任何镜像既能过预检、又能真的 clone —— 保持直连，不要应用。',
      configFile: '配置文件',
      applying: '正在应用并自检…',
      reverting: '正在还原…',
      done: '完成',
      rolledBack: '已自动还原',
      lastApply: '上次操作',
      baseline: '直连基线',
    };

    function ms(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
      return Math.round(value) + ' ms';
    }

    function label(mirror) {
      var r = mirror;
      if (!r) return '';
      // The host already decided the verdict; do not re-derive it here.
      if (r.verdict === 'ok') return TEXT.pass;
      if (r.verdict === 'over') return TEXT.slow;
      if (r.verdict === 'broken') return TEXT.broken;
      if (r.verdict === 'down') return TEXT.fail;
      if (r.ok === true) return TEXT.pass;
      // Fallback for an older payload without `verdict`.
      if (r.rounds !== undefined && r.expectedRounds !== undefined && r.rounds < r.expectedRounds) return TEXT.fail;
      if (r.worstMs !== null && r.worstMs > r.budgetMs) return TEXT.slow;
      return TEXT.fail;
    }

    function color(mirror) {
      if (mirror && mirror.verdict === 'ok') return 'var(--dsw-alias-label-success, #2f9e44)';
      if (mirror && mirror.verdict === 'over') return 'var(--dsw-alias-label-warning, #d9480f)';
      if (mirror && mirror.verdict === 'broken') return 'var(--dsw-alias-label-danger, #c92a2a)';
      if (mirror && mirror.ok === true) return 'var(--dsw-alias-label-success, #2f9e44)';
      return 'var(--dsw-alias-label-warning, #d9480f)';
    }

    // A row is "samples" plus the verdict - the numbers matter more than the
    // verdict, because a mirror that just barely passed today is a risk
    // tomorrow and the user is entitled to see that.
    function rowText(mirror) {
      var parts = [];
      if (Array.isArray(mirror.samplesMs) && mirror.samplesMs.length > 0) {
        parts.push(mirror.samplesMs.map(ms).join(' / '));
      }
      if (mirror.worstMs !== null) parts.push(TEXT.worst + ' ' + ms(mirror.worstMs));
      if (typeof mirror.meanMs === 'number') parts.push(TEXT.mean + ' ' + ms(mirror.meanMs));
      if (typeof mirror.baselineMs === 'number') parts.push(TEXT.baseline + ' ' + ms(mirror.baselineMs));
      if (mirror.cloneOk === true) parts.push(TEXT.cloneCheck + ' ' + ms(mirror.cloneMs));
      if (mirror.cloneOk === false) parts.push(TEXT.cloneCheck + ': ' + (mirror.cloneError || TEXT.fail));
      if (mirror.error) parts.push(TEXT.error + ': ' + mirror.error);
      return parts.join(' · ');
    }

    function NetBoostCard(react) {
      var e = react.createElement;

      return function Card() {
        var statusState = react.useState(null);
        var status = statusState[0];
        var setStatus = statusState[1];

        var reportState = react.useState(null);
        var report = reportState[0];
        var setReport = reportState[1];

        var busyState = react.useState('');
        var busy = busyState[0];
        var setBusy = busyState[1];

        var noteState = react.useState('');
        var note = noteState[0];
        var setNote = noteState[1];

        var refresh = react.useCallback(function () {
          return fetch(STATUS_URL, { headers: { accept: 'application/json' } })
            .then(function (response) { return response.json(); })
            .then(function (doc) {
              if (doc && doc.ok) {
                setStatus(doc);
                if (doc.lastProbe && !report) setReport(doc.lastProbe);
              }
              return doc;
            })
            .catch(function () { return null; });
        }, [report]);

        react.useEffect(function () {
          refresh();
          // Poll only while idle, so a slow probe is not fought by refreshes.
          var timer = setInterval(function () {
            if (!busy) refresh();
          }, 15000);
          return function () { clearInterval(timer); };
        }, [refresh, busy]);

        function post(url, body) {
          return fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify(body || {}),
          }).then(function (response) { return response.json(); });
        }

        function doProbe() {
          setBusy('probe');
          setNote('');
          post(PROBE_URL, {})
            .then(function (doc) {
              if (doc && doc.ok) {
                setReport(doc.report);
                setNote(
                  doc.report.recommended
                    ? TEXT.recommended + ': ' + doc.report.recommended
                    : TEXT.noRecommendation,
                );
              } else {
                setNote(doc && doc.error ? doc.error : 'probe-failed');
              }
            })
            .catch(function (error) { setNote(String(error)); })
            .finally(function () { setBusy(''); refresh(); });
        }

        function doApply(id) {
          setBusy('apply');
          setNote('');
          post(APPLY_URL, id ? { id: id } : {})
            .then(function (doc) {
              if (doc && doc.ok) {
                setNote(TEXT.done + ': ' + doc.mirror + (doc.probeMs ? ' · 自检 ' + ms(doc.probeMs) : ''));
              } else {
                setNote((doc && doc.error ? doc.error : 'apply-failed') + (doc && doc.rolledBack ? ' · ' + TEXT.rolledBack : ''));
              }
            })
            .catch(function (error) { setNote(String(error)); })
            .finally(function () { setBusy(''); refresh(); });
        }

        function doRevert() {
          setBusy('revert');
          setNote('');
          post(REVERT_URL, {})
            .then(function (doc) {
              setNote(doc && doc.ok ? (doc.message || TEXT.done) : (doc && doc.error ? doc.error : 'revert-failed'));
            })
            .catch(function (error) { setNote(String(error)); })
            .finally(function () { setBusy(''); refresh(); });
        }

        var BODY = { fontSize: '13px', lineHeight: 1.6 };
        var HEAD = { fontWeight: 600 };
        var CELL = { fontSize: '12.5px', opacity: 0.85 };
        var MONO = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '12px' };

        function button(labelText, primary, disabled, onClick) {
          return e('button', {
            type: 'button',
            disabled: disabled,
            onClick: onClick,
            style: {
              appearance: 'none',
              font: 'inherit',
              fontSize: '12.5px',
              lineHeight: 1.5,
              cursor: disabled ? 'default' : 'pointer',
              opacity: disabled ? 0.5 : 1,
              border: '1px solid transparent',
              borderRadius: '8px',
              padding: '4px 12px',
              background: primary
                ? 'var(--dsw-alias-label-primary, currentColor)'
                : 'var(--dsw-alias-bg-layer-3, rgba(127,127,127,0.08))',
              color: primary ? 'var(--dsw-alias-bg-layer-3, rgba(127,127,127,0.05))' : 'inherit',
            },
          }, labelText);
        }

        var rows = (report && Array.isArray(report.results) ? report.results : []).map(function (mirror) {
          var isActive = status && status.active && status.active.prefix === mirror.prefix;
          return e('div', {
            key: mirror.id,
            style: Object.assign({}, CELL, { display: 'flex', alignItems: 'baseline', gap: '8px', flexWrap: 'wrap' }),
          },
            e('span', { style: Object.assign({}, MONO, { minWidth: '150px' }) }, mirror.id),
            e('span', { style: { color: color(mirror), fontWeight: 600, minWidth: '64px' } }, label(mirror)),
            e('span', { style: { flex: 1, minWidth: '200px' } }, rowText(mirror)),
            isActive ? e('span', { style: { fontWeight: 600 } }, '← ' + TEXT.active) : null,
            (mirror.usable === true || mirror.verdict === 'over')
              ? button(TEXT.apply, false, busy !== '', function () { doApply(mirror.id); })
              : null,
          );
        });

        return e('div', { style: BODY },
          e('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
            e('span', { style: Object.assign({}, HEAD, { fontSize: '14px' }) }, TEXT.title),
            status && status.active
              ? e('span', { style: { color: 'var(--dsw-alias-label-success, #2f9e44)', fontWeight: 600 } },
                  TEXT.active + ': ' + (status.active.prefix || '').replace(/^https?:\/\//, '').split('/')[0])
              : e('span', { style: CELL }, TEXT.active + ': ' + TEXT.none),
            e('span', { style: { flex: 1 } }),
            button(TEXT.refresh, false, busy !== '', function () { refresh(); }),
            button(busy === 'probe' ? TEXT.probing : TEXT.probe, true, busy !== '', doProbe),
            button(busy === 'apply' ? TEXT.applying : TEXT.applyRecommended, false, busy !== '', function () { doApply(''); }),
            button(busy === 'revert' ? TEXT.reverting : TEXT.revert, false, busy !== '', doRevert),
          ),

          e('div', { style: Object.assign({}, CELL, { marginTop: '6px' }) }, TEXT.subtitle),

          e('div', { style: Object.assign({}, CELL, { marginTop: '6px' }) },
            TEXT.budget + ' ' + ms(status ? status.budgetMs : 5000) + ' · '
            + TEXT.rounds + ' ' + (status ? status.rounds : 3) + ' · '
            + TEXT.configFile + ' ' + (status && status.configFile ? status.configFile : '—')
            + (status && status.gitAvailable === false ? ' · ' + TEXT.gitMissing : ''),
          ),

          note ? e('div', {
            style: Object.assign({}, CELL, {
              marginTop: '8px',
              padding: '6px 10px',
              borderRadius: '8px',
              background: 'var(--dsw-alias-bg-layer-3, rgba(127,127,127,0.08))',
            }),
          }, note) : null,

          rows.length > 0
            ? e('div', { style: { marginTop: '10px' } }, rows)
            : e('div', { style: Object.assign({}, CELL, { marginTop: '10px' }) }, TEXT.never),

          status && status.lastApply
            ? e('div', { style: Object.assign({}, CELL, { marginTop: '10px', opacity: 0.7 }) },
                TEXT.lastApply + ': ' + (status.lastApply.at || '') + ' · '
                + (status.lastApply.mirror || status.lastApply.requested || '')
                + (status.lastApply.ok === false ? ' · ' + (status.lastApply.error || '') : ''))
            : null,
        );
      };
    }

    function registerCard(ctx) {
      if (typeof ctx.inject !== 'function') return;
      ctx.inject(['slots'], function (scope) {
        // Any response at all proves the host route exists; only a 404 or a
        // network failure reads as absent, and then no card is mounted.
        fetch(STATUS_URL, { headers: { accept: 'application/json' } })
          .then(function (response) {
            if (response.status === 404) return;
            try {
              mountCard(scope);
            } catch (error) {
              console.error('[dsh-net-boost] card skipped: ' + error);
            }
          })
          .catch(function () {});
      });
    }

    function mountCard(ctx) {
      var react;
      try {
        react = require('react');
      } catch (error) {
        console.error('[dsh-net-boost] react unavailable: ' + error);
        return;
      }
      var Card = NetBoostCard(react);
      ctx.slots.inject('plugins.bundle.config', function* () {
        yield ctx.slots.register({ name: 'plugins.bundle.config', key: PACKAGE_NAME }, Card);
      });
    }

    function apply(ctx) {
      registerCard(ctx);
    }

    exports.apply = apply;
    exports.inject = [];
    return module.exports;
  },
});
