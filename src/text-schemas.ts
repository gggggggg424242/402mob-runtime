import { z } from 'zod';

/** JSON Schema string lengths count Unicode code points, not UTF-16 code units. */
export function boundedText(min:number,max:number,trim=true) {
  const text=trim?z.string().trim():z.string();
  return text.refine(value=>{
    const length=Array.from(value).length;
    return length>=min&&length<=max;
  },`Use ${min}–${max} Unicode code points${trim?' after trimming':''}.`).meta({minLength:min,maxLength:max,
    description:`${min}–${max} Unicode code points${trim?' after trimming':''}.`});
}

/** Search clients share the existing UTF-16 budget; distinguish it from prose fields. */
export const searchText=z.string().trim().max(80).refine(value=>value.length<=80,"Use at most 80 UTF-16 code units after trimming.").meta({
  description:'At most 80 UTF-16 code units after trimming; a non-BMP character such as an emoji counts as two.',
  'x-maxUtf16CodeUnits':80,
});
