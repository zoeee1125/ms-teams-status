const enc = new TextEncoder();
const dec = new TextDecoder();

export const b64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export const unb64url = (text) =>
  Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

export const randomToken = (size = 32) => b64url(crypto.getRandomValues(new Uint8Array(size)));

export const sha256 = async (text) => b64url(await crypto.subtle.digest("SHA-256", enc.encode(text)));

const aesKey = async (secret) =>
  crypto.subtle.importKey("raw", unb64url(secret), "AES-GCM", false, ["encrypt", "decrypt"]);

// purpose 作為 AAD，避免某一用途的密文被拿到別處使用
export async function seal(secret, purpose, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: enc.encode(purpose) }, await aesKey(secret), enc.encode(text));
  return `${b64url(iv)}.${b64url(data)}`;
}

export async function open(secret, purpose, sealed) {
  const key = await aesKey(secret).catch(() => { throw new Error("TOKEN_KEY 設定錯誤"); });
  const [iv, data] = sealed.split(".");
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: unb64url(iv), additionalData: enc.encode(purpose) }, key, unb64url(data));
  return dec.decode(plain);
}

// 金鑰缺漏或長度錯誤時丟出錯誤
export const checkKey = (secret) => aesKey(secret).catch(() => { throw new Error("TOKEN_KEY 設定錯誤"); });
