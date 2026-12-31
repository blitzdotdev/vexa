/** Vexa's own contracts, from the repository this folder lives in: what we send and answer is held to them. */
import { readFileSync } from "node:fs"
import { Ajv2020 } from "ajv/dist/2020.js"
import formats from "ajv-formats"

const schemas = new Map<string, object>()
const ajv = new Ajv2020({ strict: false, allErrors: true })
;(formats as unknown as (a: Ajv2020) => void)(ajv)

/** Throws, saying where, unless `value` is a `shape` of contract `file`, e.g. `ws.v1/ws.schema.json`. */
export function expectShape(file: string, shape: string, value: unknown): void {
  let schema = schemas.get(file)
  if (!schema) {
    schema = JSON.parse(readFileSync(new URL(`../../meetings/shared/contracts/${file}`, import.meta.url), "utf8")) as object
    schemas.set(file, schema)
    ajv.addSchema(schema, file)
  }
  const at = "components" in schema ? "components/schemas" : "$defs"
  const check = ajv.getSchema(`${file}#/${at}/${shape}`)
  if (!check) throw new Error(`${file} has no ${shape}`)
  if (!check(value)) throw new Error(`not a ${shape}: ${ajv.errorsText(check.errors)}\n${JSON.stringify(value, null, 1)}`)
}

export const api = (shape: string, value: unknown): void => expectShape("api.v1/api.schema.json", shape, value)
export const ws = (shape: string, value: unknown): void => expectShape("ws.v1/ws.schema.json", shape, value)
