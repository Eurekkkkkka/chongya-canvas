// 平台适配层。只实现：查实例、查余额、关机；云扉另加设置闲时关机。
// 开发用的 Node 版只到关机；释放只在桌面端（Rust）实现。不实现：部署、开机、续租、存/删镜像、充值。
export class PlatformError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
const BASE = { aigate: "https://waas.aigate.cc", xiangong: "https://api.xiangongyun.com" };

async function call(url, { method = "GET", headers = {}, body, fetchImpl = fetch }) {
  let res;
  try {
    res = await fetchImpl(url, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers: { Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw new PlatformError("NETWORK", e?.name === "TimeoutError" ? "平台没有响应，请稍后重试" : "连不上平台，请检查网络");
  }
  // 长整数 ID 直接解析会丢精度，先转成字符串
  const raw = (await res.text()).replace(/(:\s*)(\d{16,})(?=\s*[,}\]])/g, '$1"$2"');
  try {
    return { status: res.status, json: JSON.parse(raw) };
  } catch {
    throw new PlatformError("BAD_RESPONSE", `平台返回了无法识别的内容（HTTP ${res.status}）`);
  }
}

const AIGATE_STATE = { 1: "creating", 2: "running", 3: "saving", 4: "destroyed", 8: "creating", 9: "creating", 10: "saving", 11: "stopping", 13: "starting", 15: "saving", 19: "starting", 20: "starting", 21: "destroyed", 22: "stopped", 23: "saving", 24: "saving", 26: "stopped" };
const XG_STATE = { deploying: "creating", running: "running", booting: "starting", shutting_down: "stopping", shutdown: "stopped", destroying: "destroyed", destroyed: "destroyed", saving_image: "saving", freezing: "stopping", freeze: "stopped", replacing_image: "saving" };
const num = (v) => (v === null || v === undefined || v === "" || Number.isNaN(Number(v)) ? null : Number(v));

export function aigate(token, { base = BASE.aigate, fetchImpl } = {}) {
  const req = async (path, opt = {}) => {
    const { status, json } = await call(base + "/api/openapi" + path, { ...opt, fetchImpl, headers: { Authorization: `Bearer ${token}` } });
    if (status === 401 || status === 424) throw new PlatformError("AUTH", "令牌无效或已过期，请到云扉控制台重新生成");
    if (status >= 400 || json.code !== 0) throw new PlatformError("PLATFORM", json.msg || `云扉返回错误（HTTP ${status}）`);
    return json.data;
  };
  const map = (r) => ({
    id: String(r.instanceId),
    name: r.instanceName || `实例 ${String(r.instanceId).slice(-6)}`,
    state: AIGATE_STATE[r.operationStatus] || "unknown",
    gpu: null,
    region: r.areaName || null,
    imageId: r.imageId ? String(r.imageId) : null,
    pricePerHour: null,
  });
  return {
    async balance() {
      const d = await req("/user/balance", { method: "POST" });
      const n = num(d?.balance); // 接口以分为单位
      return { amount: n === null ? null : Math.round(n) / 100, unit: "算力点" };
    },
    async instances() {
      const d = await req("/instance/page", { method: "POST", body: { current: 1, pageSize: 20 } });
      return (d?.records || []).map(map);
    },
    async instance(id) {
      const d = await req(`/instance/get?instanceId=${encodeURIComponent(id)}`);
      const s = (d?.instanceUtilList || []).find((u) => u.name === "ssh" || u.port === 22);
      // 端口用 instancePort（对外），不是 port（容器内）
      return { ...map(d), ssh: s ? { host: s.host, port: num(s.instancePort), user: s.userAccount || "root", hasPassword: !!s.password } : null };
    },
    async shutdown(id) {
      await req(`/instance/close?instanceId=${encodeURIComponent(id)}`);
    },
    async idleStop(id) {
      await req("/instance/setTimerStop", { method: "POST", body: { instanceId: id, stopType: "2", utilizationRate: 10, leisureTime: 30 } });
    },
  };
}

export function xiangong(token, { base = BASE.xiangong, fetchImpl } = {}) {
  let style = null; // 文档未写明请求头格式：先试 Bearer，令牌不被识别再试裸值
  const req = async (path, opt = {}) => {
    const styles = style ? [style] : [`Bearer ${token}`, token];
    let last;
    for (const h of styles) {
      const { status, json } = await call(base + path, { ...opt, fetchImpl, headers: { Authorization: h } });
      if (json.success === true || json.code === 200) {
        style = h;
        return json.data ?? json;
      }
      const auth = status === 401 || json.code === 1000 || /令牌/.test(json.msg || "");
      last = auth ? new PlatformError("AUTH", "令牌无效或已过期，请到仙宫云控制台重新生成") : new PlatformError("PLATFORM", json.msg || `仙宫云返回错误（HTTP ${status}）`);
      if (!auth) break;
    }
    throw last;
  };
  const map = (r) => ({
    id: String(r.id),
    name: r.name || `实例 ${String(r.id).slice(0, 6)}`,
    state: XG_STATE[r.status] || "unknown",
    gpu: r.gpu_model || null,
    region: r.data_center_name || null,
    imageId: r.image_id || null,
    pricePerHour: num(r.price_per_hour),
  });
  return {
    async balance() {
      const d = await req("/open/balance");
      return { amount: num(d && typeof d === "object" ? d.balance : d), unit: "元" };
    },
    async instances() {
      const d = await req("/open/instances");
      return (d?.list || []).map(map);
    },
    async instance(id) {
      const r = await req(`/open/instance/${encodeURIComponent(id)}`);
      return { ...map(r), ssh: r.ssh_domain ? { host: r.ssh_domain, port: num(r.ssh_port), user: r.ssh_user || "root", hasPassword: !!r.password } : null };
    },
    async shutdown(id) {
      await req("/open/instance/shutdown_release_gpu", { method: "POST", body: { id } });
    },
  };
}
export const PLATFORMS = { aigate, xiangong };
