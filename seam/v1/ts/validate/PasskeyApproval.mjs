// Generated from seam/v1/seam.schema.json by scripts/seam/gen-ts.mjs. Do not edit.
"use strict";
export const validate = validate452;
export default validate452;
const schema118 = {"type":"object","additionalProperties":false,"required":["type","approval_id","agent","ceremony","outcome","user_verified","issued_at_ms","expires_at_ms"],"properties":{"type":{"const":"passkey_approval"},"approval_id":{"$ref":"#/$defs/Id"},"agent":{"$ref":"#/$defs/AgentName"},"ceremony":{"$ref":"#/$defs/PasskeyCeremony"},"outcome":{"$ref":"#/$defs/ApprovalOutcome"},"user_verified":{"$ref":"#/$defs/Flag"},"issued_at_ms":{"$ref":"#/$defs/Uint53"},"expires_at_ms":{"$ref":"#/$defs/Uint53"}}};
const schema35 = {"type":"string","maxLength":64,"pattern":"^[A-Za-z0-9_-]{1,64}$"};
const func1 = (s) => { let n = 0; for (const _c of s) n++; return n; };
const pattern11 = new RegExp("^[A-Za-z0-9_-]{1,64}$", "u");

function validate86(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate86.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(typeof data === "string"){
if(func1(data) > 64){
validate86.errors = [{}];
return false;
}
else {
if(!pattern11.test(data)){
validate86.errors = [{}];
return false;
}
}
}
else {
validate86.errors = [{}];
return false;
}
}
validate86.errors = vErrors;
return errors === 0;
}
validate86.evaluated = {"dynamicProps":false,"dynamicItems":false};

const schema36 = {"type":"string","maxLength":64,"pattern":"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$"};
const pattern12 = new RegExp("^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$", "u");

function validate88(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate88.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(typeof data === "string"){
if(func1(data) > 64){
validate88.errors = [{}];
return false;
}
else {
if(!pattern12.test(data)){
validate88.errors = [{}];
return false;
}
}
}
else {
validate88.errors = [{}];
return false;
}
}
validate88.errors = vErrors;
return errors === 0;
}
validate88.evaluated = {"dynamicProps":false,"dynamicItems":false};

const schema85 = {"type":"object","additionalProperties":false,"required":["operation_id","identity","lease_id","epoch","browser_run","browser_request","challenge","rp_id","origin","account","credential","verification_required"],"properties":{"operation_id":{"$ref":"#/$defs/Id"},"identity":{"$ref":"#/$defs/IdentityName"},"lease_id":{"$ref":"#/$defs/Id"},"epoch":{"$ref":"#/$defs/Uint53"},"browser_run":{"$ref":"#/$defs/Id"},"browser_request":{"$ref":"#/$defs/Uint53"},"challenge":{"$ref":"#/$defs/PasskeyChallenge"},"rp_id":{"$ref":"#/$defs/RpId"},"origin":{"$ref":"#/$defs/Origin"},"account":{"$ref":"#/$defs/Party"},"credential":{"$ref":"#/$defs/Id"},"verification_required":{"$ref":"#/$defs/Flag"}}};
const func17 = Object.prototype.hasOwnProperty;
const schema44 = {"type":"string","maxLength":63,"pattern":"^[a-z0-9][a-z0-9-]{0,62}$"};
const pattern13 = new RegExp("^[a-z0-9][a-z0-9-]{0,62}$", "u");

function validate112(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate112.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(typeof data === "string"){
if(func1(data) > 63){
validate112.errors = [{}];
return false;
}
else {
if(!pattern13.test(data)){
validate112.errors = [{}];
return false;
}
}
}
else {
validate112.errors = [{}];
return false;
}
}
validate112.errors = vErrors;
return errors === 0;
}
validate112.evaluated = {"dynamicProps":false,"dynamicItems":false};

const schema37 = {"type":"integer","minimum":0,"maximum":9007199254740991,"format":"uint64"};

function validate93(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate93.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(!(((typeof data == "number") && (!(data % 1) && !isNaN(data))) && (isFinite(data)))){
validate93.errors = [{}];
return false;
}
if(errors === 0){
if((typeof data == "number") && (isFinite(data))){
if(data > 9007199254740991 || isNaN(data)){
validate93.errors = [{}];
return false;
}
else {
if(data < 0 || isNaN(data)){
validate93.errors = [{}];
return false;
}
}
}
}
validate93.errors = vErrors;
return errors === 0;
}
validate93.evaluated = {"dynamicProps":false,"dynamicItems":false};

const schema86 = {"type":"string","minLength":22,"maxLength":1366,"pattern":"^([A-Za-z0-9_-]{4})*([A-Za-z0-9_-]{2}[AEIMQUYcgkosw048]|[A-Za-z0-9_-][AQgw])?$"};
const pattern9 = new RegExp("^([A-Za-z0-9_-]{4})*([A-Za-z0-9_-]{2}[AEIMQUYcgkosw048]|[A-Za-z0-9_-][AQgw])?$", "u");

function validate287(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate287.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(typeof data === "string"){
if(func1(data) > 1366){
validate287.errors = [{}];
return false;
}
else {
if(func1(data) < 22){
validate287.errors = [{}];
return false;
}
else {
if(!pattern9.test(data)){
validate287.errors = [{}];
return false;
}
}
}
}
else {
validate287.errors = [{}];
return false;
}
}
validate287.errors = vErrors;
return errors === 0;
}
validate287.evaluated = {"dynamicProps":false,"dynamicItems":false};

const schema87 = {"type":"string","maxLength":253,"pattern":"^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$"};
const pattern26 = new RegExp("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$", "u");

function validate289(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate289.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(typeof data === "string"){
if(func1(data) > 253){
validate289.errors = [{}];
return false;
}
else {
if(!pattern26.test(data)){
validate289.errors = [{}];
return false;
}
}
}
else {
validate289.errors = [{}];
return false;
}
}
validate289.errors = vErrors;
return errors === 0;
}
validate289.evaluated = {"dynamicProps":false,"dynamicItems":false};

const schema48 = {"type":"string","maxLength":270,"pattern":"^https?://([a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?|\\[[0-9a-f:.]{2,45}\\])(:[0-9]{1,5})?$"};
const pattern15 = new RegExp("^https?://([a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?|\\[[0-9a-f:.]{2,45}\\])(:[0-9]{1,5})?$", "u");

function validate127(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate127.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(typeof data === "string"){
if(func1(data) > 270){
validate127.errors = [{}];
return false;
}
else {
if(!pattern15.test(data)){
validate127.errors = [{}];
return false;
}
}
}
else {
validate127.errors = [{}];
return false;
}
}
validate127.errors = vErrors;
return errors === 0;
}
validate127.evaluated = {"dynamicProps":false,"dynamicItems":false};

const schema60 = {"type":"string","maxLength":256};

function validate160(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate160.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(typeof data === "string"){
if(func1(data) > 256){
validate160.errors = [{}];
return false;
}
}
else {
validate160.errors = [{}];
return false;
}
}
validate160.errors = vErrors;
return errors === 0;
}
validate160.evaluated = {"dynamicProps":false,"dynamicItems":false};

const schema75 = {"type":"boolean"};

function validate218(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate218.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(typeof data !== "boolean"){
validate218.errors = [{}];
return false;
}
validate218.errors = vErrors;
return errors === 0;
}
validate218.evaluated = {"dynamicProps":false,"dynamicItems":false};


function validate280(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate280.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if(((((((((((((data.operation_id === undefined) && (missing0 = "operation_id")) || ((data.identity === undefined) && (missing0 = "identity"))) || ((data.lease_id === undefined) && (missing0 = "lease_id"))) || ((data.epoch === undefined) && (missing0 = "epoch"))) || ((data.browser_run === undefined) && (missing0 = "browser_run"))) || ((data.browser_request === undefined) && (missing0 = "browser_request"))) || ((data.challenge === undefined) && (missing0 = "challenge"))) || ((data.rp_id === undefined) && (missing0 = "rp_id"))) || ((data.origin === undefined) && (missing0 = "origin"))) || ((data.account === undefined) && (missing0 = "account"))) || ((data.credential === undefined) && (missing0 = "credential"))) || ((data.verification_required === undefined) && (missing0 = "verification_required"))){
validate280.errors = [{}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!(func17.call(schema85.properties, key0))){
validate280.errors = [{}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.operation_id !== undefined){
const _errs2 = errors;
if(!(validate86(data.operation_id, {instancePath:instancePath+"/operation_id",parentData:data,parentDataProperty:"operation_id",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate86.errors : vErrors.concat(validate86.errors);
errors = vErrors.length;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.identity !== undefined){
const _errs3 = errors;
if(!(validate112(data.identity, {instancePath:instancePath+"/identity",parentData:data,parentDataProperty:"identity",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate112.errors : vErrors.concat(validate112.errors);
errors = vErrors.length;
}
var valid0 = _errs3 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.lease_id !== undefined){
const _errs4 = errors;
if(!(validate86(data.lease_id, {instancePath:instancePath+"/lease_id",parentData:data,parentDataProperty:"lease_id",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate86.errors : vErrors.concat(validate86.errors);
errors = vErrors.length;
}
var valid0 = _errs4 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.epoch !== undefined){
const _errs5 = errors;
if(!(validate93(data.epoch, {instancePath:instancePath+"/epoch",parentData:data,parentDataProperty:"epoch",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate93.errors : vErrors.concat(validate93.errors);
errors = vErrors.length;
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.browser_run !== undefined){
const _errs6 = errors;
if(!(validate86(data.browser_run, {instancePath:instancePath+"/browser_run",parentData:data,parentDataProperty:"browser_run",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate86.errors : vErrors.concat(validate86.errors);
errors = vErrors.length;
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.browser_request !== undefined){
const _errs7 = errors;
if(!(validate93(data.browser_request, {instancePath:instancePath+"/browser_request",parentData:data,parentDataProperty:"browser_request",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate93.errors : vErrors.concat(validate93.errors);
errors = vErrors.length;
}
var valid0 = _errs7 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.challenge !== undefined){
const _errs8 = errors;
if(!(validate287(data.challenge, {instancePath:instancePath+"/challenge",parentData:data,parentDataProperty:"challenge",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate287.errors : vErrors.concat(validate287.errors);
errors = vErrors.length;
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.rp_id !== undefined){
const _errs9 = errors;
if(!(validate289(data.rp_id, {instancePath:instancePath+"/rp_id",parentData:data,parentDataProperty:"rp_id",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate289.errors : vErrors.concat(validate289.errors);
errors = vErrors.length;
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.origin !== undefined){
const _errs10 = errors;
if(!(validate127(data.origin, {instancePath:instancePath+"/origin",parentData:data,parentDataProperty:"origin",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate127.errors : vErrors.concat(validate127.errors);
errors = vErrors.length;
}
var valid0 = _errs10 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.account !== undefined){
const _errs11 = errors;
if(!(validate160(data.account, {instancePath:instancePath+"/account",parentData:data,parentDataProperty:"account",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate160.errors : vErrors.concat(validate160.errors);
errors = vErrors.length;
}
var valid0 = _errs11 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.credential !== undefined){
const _errs12 = errors;
if(!(validate86(data.credential, {instancePath:instancePath+"/credential",parentData:data,parentDataProperty:"credential",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate86.errors : vErrors.concat(validate86.errors);
errors = vErrors.length;
}
var valid0 = _errs12 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.verification_required !== undefined){
const _errs13 = errors;
if(!(validate218(data.verification_required, {instancePath:instancePath+"/verification_required",parentData:data,parentDataProperty:"verification_required",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate218.errors : vErrors.concat(validate218.errors);
errors = vErrors.length;
}
var valid0 = _errs13 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
}
}
}
}
}
}
}
}
else {
validate280.errors = [{}];
return false;
}
}
validate280.errors = vErrors;
return errors === 0;
}
validate280.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};

const schema55 = {"enum":["approved","denied"]};

function validate151(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate151.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(!((data === "approved") || (data === "denied"))){
validate151.errors = [{}];
return false;
}
validate151.errors = vErrors;
return errors === 0;
}
validate151.evaluated = {"dynamicProps":false,"dynamicItems":false};


function validate452(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate452.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if(((((((((data.type === undefined) && (missing0 = "type")) || ((data.approval_id === undefined) && (missing0 = "approval_id"))) || ((data.agent === undefined) && (missing0 = "agent"))) || ((data.ceremony === undefined) && (missing0 = "ceremony"))) || ((data.outcome === undefined) && (missing0 = "outcome"))) || ((data.user_verified === undefined) && (missing0 = "user_verified"))) || ((data.issued_at_ms === undefined) && (missing0 = "issued_at_ms"))) || ((data.expires_at_ms === undefined) && (missing0 = "expires_at_ms"))){
validate452.errors = [{}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((((((key0 === "type") || (key0 === "approval_id")) || (key0 === "agent")) || (key0 === "ceremony")) || (key0 === "outcome")) || (key0 === "user_verified")) || (key0 === "issued_at_ms")) || (key0 === "expires_at_ms"))){
validate452.errors = [{}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.type !== undefined){
const _errs2 = errors;
if("passkey_approval" !== data.type){
validate452.errors = [{}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.approval_id !== undefined){
const _errs3 = errors;
if(!(validate86(data.approval_id, {instancePath:instancePath+"/approval_id",parentData:data,parentDataProperty:"approval_id",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate86.errors : vErrors.concat(validate86.errors);
errors = vErrors.length;
}
var valid0 = _errs3 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.agent !== undefined){
const _errs4 = errors;
if(!(validate88(data.agent, {instancePath:instancePath+"/agent",parentData:data,parentDataProperty:"agent",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate88.errors : vErrors.concat(validate88.errors);
errors = vErrors.length;
}
var valid0 = _errs4 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.ceremony !== undefined){
const _errs5 = errors;
if(!(validate280(data.ceremony, {instancePath:instancePath+"/ceremony",parentData:data,parentDataProperty:"ceremony",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate280.errors : vErrors.concat(validate280.errors);
errors = vErrors.length;
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.outcome !== undefined){
const _errs6 = errors;
if(!(validate151(data.outcome, {instancePath:instancePath+"/outcome",parentData:data,parentDataProperty:"outcome",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate151.errors : vErrors.concat(validate151.errors);
errors = vErrors.length;
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.user_verified !== undefined){
const _errs7 = errors;
if(!(validate218(data.user_verified, {instancePath:instancePath+"/user_verified",parentData:data,parentDataProperty:"user_verified",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate218.errors : vErrors.concat(validate218.errors);
errors = vErrors.length;
}
var valid0 = _errs7 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.issued_at_ms !== undefined){
const _errs8 = errors;
if(!(validate93(data.issued_at_ms, {instancePath:instancePath+"/issued_at_ms",parentData:data,parentDataProperty:"issued_at_ms",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate93.errors : vErrors.concat(validate93.errors);
errors = vErrors.length;
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.expires_at_ms !== undefined){
const _errs9 = errors;
if(!(validate93(data.expires_at_ms, {instancePath:instancePath+"/expires_at_ms",parentData:data,parentDataProperty:"expires_at_ms",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate93.errors : vErrors.concat(validate93.errors);
errors = vErrors.length;
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
}
}
}
}
else {
validate452.errors = [{}];
return false;
}
}
validate452.errors = vErrors;
return errors === 0;
}
validate452.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};

