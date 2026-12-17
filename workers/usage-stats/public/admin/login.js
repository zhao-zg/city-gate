(function () {
  'use strict';

  var ERROR_TEXT = {
    'admin not configured': '后台尚未配置管理员密钥，请先设置 Worker secrets。',
    'invalid credentials': '账号或密码错误。',
    'too many attempts': '尝试次数过多，请稍后再试。',
    'invalid origin': '请求来源无效，请刷新页面后重试。',
    'unauthorized': '登录已过期，请重新登录。',
    'internal error': '后台暂时不可用，请稍后重试。',
    'invalid JSON': '请求格式无效。',
    'method not allowed': '请求方法不受支持。',
    'not found': '接口不存在。'
  };

  var form = document.getElementById('login-form');
  var username = document.getElementById('login-username');
  var password = document.getElementById('login-password');
  var submit = document.getElementById('login-submit');
  var errorBox = document.getElementById('login-error');
  var bootError = document.getElementById('boot-error');

  function errorText(code, status) {
    if (code && ERROR_TEXT[code]) return ERROR_TEXT[code];
    if (status === 401) return ERROR_TEXT.unauthorized;
    if (status === 403) return ERROR_TEXT['invalid origin'];
    if (status === 429) return ERROR_TEXT['too many attempts'];
    if (status === 503) return ERROR_TEXT['admin not configured'];
    return code ? String(code) : '请求失败（HTTP ' + (status || '未知') + '）';
  }

  function parseResponse(response) {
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
    return fetch(url, opts).then(parseResponse);
  }

  function showError(message) {
    errorBox.hidden = !message;
    errorBox.textContent = message || '';
  }

  function bootErrorShow(message) {
    bootError.hidden = !message;
    bootError.textContent = message || '';
  }

  var reason = new URLSearchParams(window.location.search).get('error');
  if (reason === 'expired') showError('登录已过期，请重新登录。');
  if (reason === 'not-configured') showError(ERROR_TEXT['admin not configured']);

  requestJson('/admin/api/me').then(function () {
    window.location.replace('./');
  }).catch(function (error) {
    if (error && error.status === 401) return;
    if (error && error.code === 'admin not configured') {
      showError(error.message);
      return;
    }
    if (error && error.status === 503) {
      showError(error.message);
      return;
    }
    bootErrorShow(error && error.message ? error.message : '后台初始化失败。');
  });

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    var user = username.value.trim();
    var pass = password.value;
    if (!user || !pass) {
      showError('请输入管理员账号和密码。');
      return;
    }
    showError('');
    bootErrorShow('');
    submit.disabled = true;
    submit.textContent = '登录中…';
    requestJson('/admin/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: user, password: pass })
    }).then(function () {
      window.location.replace('./');
    }).catch(function (error) {
      showError(error && error.message ? error.message : '登录失败。');
      submit.disabled = false;
      submit.textContent = '登录';
    });
  });
}());
