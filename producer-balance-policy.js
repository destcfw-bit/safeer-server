// Versioned producer policy: existing paid history remains under its original rules.
export const PRODUCER_POLICY_START='2026-12-18T00:00:00+03:00';
export function producerPolicyAt(now=new Date(),policy={}) {
 return new Date(now)>=new Date(PRODUCER_POLICY_START)?{...policy,producerCarryForward:true,producerReserve:1.5}:policy;
}
