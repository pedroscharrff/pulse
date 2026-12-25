import crypto from "node:crypto";
import QRCode from "qrcode";

/**
 * Remove acentos e normaliza para ASCII seguro no padrao BACEN EMVCo.
 */
export function sanitizeAscii(value, maxLen = 25, fallback = "") {
  const cleaned = String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9 @._\-\/]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const out = cleaned || fallback;
  return out.slice(0, maxLen);
}

const CHAVE_ALEATORIA = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cpfConfere(digits) {
  const dv = (n) => ([...digits.slice(0, n)].reduce((soma, d, i) => soma + d * (n + 1 - i), 0) * 10) % 11 % 10;
  return dv(9) === Number(digits[9]) && dv(10) === Number(digits[10]);
}

/**
 * Detecta o tipo da chave Pix a partir do valor informado.
 */
export function detectPixKeyType(rawKey) {
  const value = String(rawKey || "").trim();
  if (!value) return "aleatoria";
  if (CHAVE_ALEATORIA.test(value)) return "aleatoria";
  if (value.includes("@")) return "email";
  if (value.startsWith("+")) return "telefone";
  const digits = value.replace(/\D/g, "");
  if (digits.length === 14) return "cnpj";
  if (digits.length === 11) {
    // Celular e CPF têm 11 dígitos: DDD + 9 que não fecha como CPF é celular.
    return digits[2] === "9" && (/[()\s]/.test(value) || !cpfConfere(digits)) ? "telefone" : "cpf";
  }
  if (digits.length === 10) return "telefone";
  return "aleatoria";
}

/**
 * Normaliza a chave Pix para o formato exigido pelo BACEN no campo 26-01.
 */
export function normalizePixKey(rawKey, keyTypeHint) {
  const value = String(rawKey || "").trim();
  if (!value) {
    throw new Error("Chave Pix obrigatoria para gerar BR Code.");
  }
  const keyType =
    keyTypeHint && ["cpf", "cnpj", "email", "telefone", "aleatoria"].includes(keyTypeHint)
      ? keyTypeHint
      : detectPixKeyType(value);

  if (keyType === "email") {
    return { key: value.toLowerCase().slice(0, 77), keyType };
  }
  if (keyType === "cpf") {
    const digits = value.replace(/\D/g, "");
    if (digits.length !== 11) {
      throw new Error("Chave Pix CPF inválida: informe os 11 dígitos.");
    }
    return { key: digits, keyType };
  }
  if (keyType === "cnpj") {
    const digits = value.replace(/\D/g, "");
    if (digits.length !== 14) {
      throw new Error("Chave Pix CNPJ inválida: informe os 14 dígitos.");
    }
    return { key: digits, keyType };
  }
  if (keyType === "telefone") {
    const digits = value.replace(/\D/g, "");
    if (digits.length < 10 || digits.length > 13) {
      throw new Error("Chave Pix de telefone inválida: informe o DDD e o número.");
    }
    const withCountry = digits.startsWith("55") && digits.length >= 12 ? digits : "55" + digits;
    return { key: "+" + withCountry, keyType };
  }
  return { key: value.slice(0, 77), keyType: "aleatoria" };
}

/**
 * Confere a chave antes de salvar: a que o gerador recusa derruba todo agendamento com sinal, e a que
 * nenhum banco reconhece gera um QR que ninguém paga. Devolve o tipo; vazia é permitida (sem Pix).
 */
export function conferirChavePix(rawKey, keyTypeHint) {
  const value = String(rawKey || "").trim();
  if (!value) return "aleatoria";
  try {
    const { key, keyType } = normalizePixKey(value, keyTypeHint);
    const formato = { email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/, aleatoria: CHAVE_ALEATORIA }[keyType];
    if (value.length > 77 || (formato && !formato.test(key))) {
      throw new Error("Chave Pix inválida: confira o tipo e se ela está completa, igual ao app do banco.");
    }
    return keyType;
  } catch (err) {
    throw Object.assign(err, { status: 400, code: "INVALID_PIX_KEY" });
  }
}

/**
 * Gera um txid alfanumerico valido (ate 25 caracteres) no padrao BACEN.
 */
export function makePixTxid(prefix = "PLS") {
  const cleanPrefix =
    String(prefix || "PLS")
      .replace(/[^A-Za-z0-9]/g, "")
      .toUpperCase()
      .slice(0, 6) || "PLS";
  const ts = Date.now().toString(36).toUpperCase();
  const rnd = crypto.randomBytes(5).toString("hex").toUpperCase();
  return (cleanPrefix + ts + rnd).slice(0, 25);
}

/**
 * Monta um campo TLV (Tag-Length-Value) EMVCo.
 */
export function tlv(id, value) {
  const str = String(value);
  const byteLen = Buffer.byteLength(str, "utf8");
  if (byteLen > 99) {
    throw new Error(`Campo EMVCo ${id} excede 99 bytes (${byteLen}).`);
  }
  return `${id}${String(byteLen).padStart(2, "0")}${str}`;
}

/**
 * Calcula o CRC16-CCITT (polinomio 0x1021, inicial 0xFFFF) exigido pelo BACEN.
 */
export function crc16ccitt(payload) {
  let crc = 0xffff;
  const bytes = Buffer.from(String(payload), "utf8");
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i] << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

/**
 * Valida a integridade CRC16 e estrutura basica de um payload Pix Copia e Cola.
 */
export function verifyPixPayload(payload) {
  const str = String(payload || "").trim();
  if (str.length < 30 || !str.startsWith("000201")) return false;
  const crcTagIdx = str.lastIndexOf("6304");
  if (crcTagIdx === -1 || crcTagIdx !== str.length - 8) return false;
  const bodyWithTag = str.slice(0, crcTagIdx + 4);
  const providedCrc = str.slice(crcTagIdx + 4).toUpperCase();
  return crc16ccitt(bodyWithTag) === providedCrc;
}

/**
 * Gera o BR Code Pix estatico (EMVCo + CRC16-CCITT) de forma sincrona.
 */
export function generatePixPayload({
  key,
  keyType,
  merchantName,
  merchantCity,
  amountCents = 0,
  txid,
  description = "",
}) {
  const normalized = normalizePixKey(key, keyType);
  const safeTxid = txid
    ? String(txid).replace(/[^A-Za-z0-9]/g, "").slice(0, 25) || "***"
    : makePixTxid("PLS");

  const guiField = tlv("00", "br.gov.bcb.pix");
  const keyField = tlv("01", normalized.key);

  let descField = "";
  if (description) {
    const overhead = Buffer.byteLength(guiField + keyField, "utf8") + 4;
    const maxDesc = Math.max(0, 99 - overhead);
    const cleanDesc = sanitizeAscii(description, maxDesc, "");
    if (cleanDesc) {
      descField = tlv("02", cleanDesc);
    }
  }

  const merchantAccountInfo = tlv("26", guiField + keyField + descField);
  const name = sanitizeAscii(merchantName, 25, "PULSO CLINICA").toUpperCase();
  const city = sanitizeAscii(merchantCity, 15, "SAO PAULO").toUpperCase();
  const cents = Math.max(0, Math.round(Number(amountCents) || 0));

  const parts = [
    tlv("00", "01"),
    merchantAccountInfo,
    tlv("52", "0000"),
    tlv("53", "986"),
  ];

  if (cents > 0) {
    parts.push(tlv("54", (cents / 100).toFixed(2)));
  }

  parts.push(
    tlv("58", "BR"),
    tlv("59", name),
    tlv("60", city),
    tlv("62", tlv("05", safeTxid)),
  );

  const withoutCrc = parts.join("") + "6304";
  const crc = crc16ccitt(withoutCrc);
  const payload = withoutCrc + crc;

  return {
    payload,
    txid: safeTxid,
    normalizedKey: normalized.key,
    keyType: normalized.keyType,
    amountCents: cents,
    merchantName: name,
    merchantCity: city,
  };
}

/**
 * Gera payload BR Code + QR Code em Data URL (PNG) e SVG pronto para renderizacao.
 */
export async function generatePixQr(options) {
  const result = generatePixPayload(options);
  const [qrDataUrl, qrSvg] = await Promise.all([
    QRCode.toDataURL(result.payload, {
      errorCorrectionLevel: "M",
      margin: 2,
      width: 320,
      color: { dark: "#111318", light: "#ffffff" },
    }),
    QRCode.toString(result.payload, {
      type: "svg",
      errorCorrectionLevel: "M",
      margin: 1,
      color: { dark: "#111318", light: "#ffffff" },
    }),
  ]);

  return {
    ...result,
    qrDataUrl,
    qrSvg,
  };
}