import { digestObject } from './canonical.mjs';
import { BUILD, buildContract, buildRequest } from './requests.mjs';

// The finite-local implementation has exactly one budget and one observer.
// A looser budget cannot be honored either: it changes the request identity.
// Recompute using local definitions before displaying any imported plan.
export function matchFiniteProfile(bundle) {
  let field = 'contract';
  try {
    const {contract,subject,invariant,requestObjects} = bundle;
    const expected = buildContract(invariant, {propertyId:contract.propertyId,question:contract.question});
    if (digestObject(expected) !== digestObject(contract)) return {ok:false,field};
    field = 'subject.buildSha256';
    if (digestObject(BUILD) !== subject.buildSha256 || digestObject(BUILD) !== digestObject(bundle.build))
      return {ok:false,field};
    const request = buildRequest(expected, subject);
    for (const [name, value] of Object.entries(request.objects)) {
      field = 'request.' + name + 'Sha256';
      if (digestObject(value) !== digestObject(requestObjects[name])) return {ok:false,field};
    }
    field = 'requestSha256';
    return request.requestSha256 === bundle.requestSha256 ? {ok:true} : {ok:false,field};
  } catch {
    return {ok:false,field};
  }
}
