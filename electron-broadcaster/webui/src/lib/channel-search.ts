export function channelSearchText(value: string) {
  return value.normalize("NFKD").toLowerCase()
    .replace(/\p{M}|ـ/gu, "")
    .replace(/ى/g, "ي")
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x660))
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/(^| )بيا?ن(?= |$)|(^| )بي اي?ن(?= |$)/g, "$1$2bein")
    .replace(/(^| )سبورتس?(?= |$)/g, "$1sport")
    .replace(/(^| )ماكس(?= |$)/g, "$1max")
    .replace(/\b0+(\d+)\b/g, "$1")
    .trim();
}

export function matchesChannelSearch(text: string, terms: string[]) {
  return terms.every((term) => /^\d+$/.test(term) ? ` ${text} `.includes(` ${term} `) : text.includes(term));
}
