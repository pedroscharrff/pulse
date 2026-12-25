/**
 * Sessão do Baileys cifrada em disco. Mesmo formato de pastas do
 * useMultiFileAuthState (um arquivo por chave), mas cada arquivo é gravado
 * com AES-256-GCM pela chave do Pulso (secrets.mjs). Quem copia
 * data/whatsapp/sessions sem a chave não consegue assumir o número.
 *
 * Sessão antiga em texto puro continua abrindo e é recifrada na hora.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { decryptSecret, encryptSecret } from "./secrets.mjs";

const ENC_PREFIX = "enc1:";

// Um arquivo por vez: o Baileys grava a mesma chave em paralelo.
const filas = new Map();
function emFila(arquivo, tarefa) {
  const anterior = filas.get(arquivo) || Promise.resolve();
  const proxima = anterior.then(tarefa, tarefa);
  const fim = proxima.catch(() => {});
  filas.set(arquivo, fim);
  fim.then(() => {
    if (filas.get(arquivo) === fim) filas.delete(arquivo);
  });
  return proxima;
}

/** Espera terminar o que está sendo gravado: creds.json pela metade obriga a ler o QR de novo. */
export const sessaoGravada = () => Promise.all(filas.values());

const nomeSeguro = (arquivo) => arquivo.replace(/\//g, "__").replace(/:/g, "-");

export async function useEncryptedFileAuthState(pasta, { BufferJSON, initAuthCreds, proto }) {
  await fs.mkdir(pasta, { recursive: true, mode: 0o700 });

  const gravar = (dados, arquivo) => {
    const alvo = path.join(pasta, nomeSeguro(arquivo));
    return emFila(alvo, () =>
      fs.writeFile(alvo, encryptSecret(JSON.stringify(dados, BufferJSON.replacer)), { mode: 0o600 })
    );
  };

  const ler = async (arquivo) => {
    const alvo = path.join(pasta, nomeSeguro(arquivo));
    try {
      return await emFila(alvo, async () => {
        const bruto = await fs.readFile(alvo, "utf8");
        const cifrado = bruto.startsWith(ENC_PREFIX);
        // Chave errada ou arquivo adulterado: tratado como ausente (nova
        // sessão, novo QR), nunca como dado válido.
        const texto = cifrado ? decryptSecret(bruto) : bruto;
        if (!texto) return null;
        const valor = JSON.parse(texto, BufferJSON.reviver);
        if (!cifrado) {
          await fs.writeFile(alvo, encryptSecret(JSON.stringify(valor, BufferJSON.replacer)), { mode: 0o600 });
        }
        return valor;
      });
    } catch {
      return null;
    }
  };

  const apagar = (arquivo) => {
    const alvo = path.join(pasta, nomeSeguro(arquivo));
    return emFila(alvo, () => fs.unlink(alvo).catch(() => {}));
  };

  const creds = (await ler("creds.json")) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (tipo, ids) => {
          const dados = {};
          await Promise.all(
            ids.map(async (id) => {
              let valor = await ler(`${tipo}-${id}.json`);
              if (tipo === "app-state-sync-key" && valor) {
                valor = proto.Message.AppStateSyncKeyData.fromObject(valor);
              }
              dados[id] = valor;
            })
          );
          return dados;
        },
        set: async (dados) => {
          const tarefas = [];
          for (const categoria in dados) {
            for (const id in dados[categoria]) {
              const valor = dados[categoria][id];
              const arquivo = `${categoria}-${id}.json`;
              tarefas.push(valor ? gravar(valor, arquivo) : apagar(arquivo));
            }
          }
          await Promise.all(tarefas);
        },
      },
    },
    saveCreds: () => gravar(creds, "creds.json"),
  };
}
