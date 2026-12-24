// Best effort, applied only to copies returned to AI clients: the archive, index and dashboard
// keep the original. A cue anywhere in a message exposes the codes in all of its text fields.
const CUE=/[驗验][證证証][碼码]|[認认][證証证][碼码]|[確确][認认][碼码]|校[驗验][碼码]|[動动][態态]密[碼码]|一次性密[碼码]|(?:認証|確認)(?:コード|番号)|인증 ?번호|(?<!\p{Script=Latin})(?:OTP|PIN|passcode|one[- ]time password|code)(?!\p{Script=Latin})/iu;
// Linear time: a match starts only at the first digit of a group (or a URL), and digits and
// separators never overlap. The first alternatives consume what must stay: URLs, dates, phone and
// card numbers, decimals, grouped amounts and longer numbers. Only the named group is masked.
const D='[0-9０-９]',SP='[ \\u00a0\\u3000]',HY='[-\\u2010-\\u2013\\uff0d]';
// 3+3 and 4+4 digits are code shapes, so a third group makes them a longer number only as a card
// number (4+4+4) or after "+"; a group that starts a date never counts.
const LONG=`(?:(?<=\\+)${D}{1,3}(?:${SP}${D}{3,4}){2,3}|${D}{4}${SP}${D}{3}${SP}${D}{3,4}|${D}{3}(?:${SP}${D}{4}){2}|${D}{4}(?:${SP}${D}{4}){2,})(?!${D}|(?:${HY}|[/.])${D})`;
const NUMBERS=new RegExp(`(?:://|www\\.)[!-~]+|(?<!${D})(?:${D}+(?:(?:${HY}|/)${D}+){2,}|${D}+(?:\\.${D}+)+|${D}{1,3}(?:,${D}{3})+(?:\\.${D}+)?(?!${D})|${LONG}|(?<hyphen>${D}+${HY}${D}+)(?!\\.?${D})|(?<code>(?:${D}{3,4}${SP}${D}{3,4}|${D}{2}${SP}${D}{2})(?!\\.?${D}|${HY}${D})|${D}{4,8}(?!${D}))|${D}{9,})`,'gu');
const DIGIT=new RegExp(D,'g'),stars=value=>value.replace(DIGIT,'*');
const mask=text=>text.replace(NUMBERS,(match,...rest)=>{
  const {hyphen,code}=rest.at(-1),length=hyphen?hyphen.length-1:0;
  return code||length>=4&&length<=8?stars(match):match;
});
export function maskCodes(message){
  const {text,card,media}=message;
  if(!CUE.test([text,card?.altText,media?.customText].filter(Boolean).join('\n').normalize('NFKC')))return message;
  const copy={...message,...(text?{text:mask(text)}:{}),...(card?.altText?{card:{...card,altText:mask(card.altText)}}:{}),...(media?.customText?{media:{...media,customText:mask(media.customText)}}:{})};
  return copy.text===text&&copy.card?.altText===card?.altText&&copy.media?.customText===media?.customText?message:{...copy,codesMasked:true};
}
