/**
 * Stringifies an arbitrary value without ever throwing and without the implicit
 * `[object Object]` that `String(obj)` produces. Used on error/diagnostic paths where the input
 * is untrusted (`catch (e)` yields `unknown`).
 */
export function safeString(value: unknown): string {
  switch (typeof value) {
    case 'string':
      return value;
    case 'number':
    case 'boolean':
    case 'bigint':
    case 'symbol':
      return value.toString();
    case 'undefined':
      return 'undefined';
    case 'function':
      return `[Function ${value.name || 'anonymous'}]`;
    default:
      break;
  }
  if (value === null) return 'null';
  try {
    const json = JSON.stringify(value);
    if (typeof json === 'string') return json;
  } catch {
    // circular structure / BigInt member — fall through
  }
  return Object.prototype.toString.call(value);
}
