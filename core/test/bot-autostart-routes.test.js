const assert = require('node:assert/strict');
const test = require('node:test');

/**
 * 开机自启管理 API（仅 admin / super_admin）。
 *
 *   GET  /api/admin/autostart   查状态
 *   POST /api/admin/autostart   { action: install | uninstall | start | stop }
 */

const { registerAdminAutostartRoutes } = require('../src/controllers/admin-autostart-routes');

function harness({ requireAdminRole } = {}) {
    const routes = [];
    const app = {
        get: (path, ...handlers) => routes.push({ method: 'get', path, handlers }),
        post: (path, ...handlers) => routes.push({ method: 'post', path, handlers }),
    };
    const guard = requireAdminRole || ((req, res) => {
        res.status(403).json({ ok: false, error: 'forbidden' });
        return false;
    });
    registerAdminAutostartRoutes({ app, requireAdminRole: guard, sendProviderError: (res, error) => res.status(500).json({ ok: false, error: error.message }) });
    return routes;
}

function respond(handler, body) {
    const payload = {};
    const res = {
        json: (value) => Object.assign(payload, value),
        status: () => ({ json: (value) => Object.assign(payload, value) }),
    };
    // 管理员校验中间件可能同步返回（403），也可能返回 Promise
    const result = handler({ body }, res);
    return Promise.resolve(result).then(() => payload);
}

test('开机自启路由必须挂上管理员校验', () => {
    const routes = harness();
    const get = routes.find(r => r.method === 'get' && r.path === '/api/admin/autostart');
    const post = routes.find(r => r.method === 'post' && r.path === '/api/admin/autostart');
    assert.ok(get);
    assert.ok(post);
    for (const route of [get, post]) {
        assert.ok(route.handlers.length >= 2, '必须带 requireAdminRole 中间件');
        assert.equal(typeof route.handlers[0], 'function');
    }
});

test('非管理员访问返回 403', async () => {
    const routes = harness();
    const get = routes.find(r => r.method === 'get' && r.path === '/api/admin/autostart');
    const payload = await respond(get.handlers[0], {});
    assert.equal(payload.ok, false);
    assert.equal(payload.error, 'forbidden');
});

test('管理员可以查询自启状态', async () => {
    const routes = harness({ requireAdminRole: (req, res, next) => next() });
    const get = routes.find(r => r.method === 'get' && r.path === '/api/admin/autostart');
    const payload = await respond(get.handlers[1], {});
    assert.equal(payload.ok, true);
    assert.ok(payload.status, '要返回 status');
    assert.equal(typeof payload.status.supported, 'boolean');
});

test('未知操作返回 400', async () => {
    const routes = harness({ requireAdminRole: (req, res, next) => next() });
    const post = routes.find(r => r.method === 'post' && r.path === '/api/admin/autostart');
    const payload = await respond(post.handlers[1], { action: 'explode' });
    assert.equal(payload.ok, false);
    assert.match(payload.error, /未知操作/);
});
