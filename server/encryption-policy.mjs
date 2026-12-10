import {InternalError} from '@evex/linejs/base';

// A request-local E2EE object that inherits the live client.e2ee, so overrides
// never touch the shared instance. LineJS 3.6 decrypts through ES private
// methods, which an Object.create view lacks ("Receiver must be an instance of
// class E2EE"). Constructing through the SDK class with the live instance as
// prototype yields a real instance that still inherits it.
export function e2eeView(client){
  const View=function(){};View.prototype=client.e2ee;
  return Reflect.construct(client.e2ee.constructor,[client],View);
}

// Resume, reads, monitoring and message preparation use existing keys only.
// The SDK's NOT_FOUND fallback may otherwise register a replacement group key.
// QR setup retains its separate explicit enrollment path on the original SDK.
export function existingKeyE2EE(client){
  const view=e2eeView(client);
  view.tryRegisterE2EEGroupKey=()=>{throw new InternalError('RequestError','An existing group encryption key is required.',{code:'NOT_FOUND'});};
  view.registerE2EEKeyPair=()=>{throw new InternalError('NoE2EEKey','An existing encryption key is required.');};
  return view;
}
