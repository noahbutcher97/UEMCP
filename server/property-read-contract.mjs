function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  for (const nested of Object.values(value)) deepFreeze(nested);
  return Object.freeze(value);
}

export const PROPERTY_READ_REASON_GROUPS = deepFreeze({
  parserCore: {
    unknownStruct: 'unknown_struct',
    unknownPropertyType: 'unknown_property_type',
    unexpectedPreamble: 'unexpected_preamble',
    serialRangeOutOfBounds: 'serial_range_out_of_bounds',
    valueOverrunsSerial: 'value_overruns_serial',
    tagHeaderReadFailed: 'tag_header_read_failed',
    propertyTagExtensions: 'property_tag_extensions',
    valueReadFailed: 'value_read_failed',
    delegateNotSerialized: 'delegate_not_serialized',
    localizedText: 'localized_text',
    sizeBudgetExceeded: 'size_budget_exceeded',
    structPayloadSizeMismatch: 'struct_payload_size_mismatch',
    structStreamIncomplete: 'struct_stream_incomplete',
  },
  containers: {
    complexElementContainer: 'complex_element_container',
    containerCountUnreasonable: 'container_count_unreasonable',
    containerPayloadSizeMismatch: 'container_payload_size_mismatch',
    containerLayoutAmbiguous: 'container_layout_ambiguous',
    setWithRemovedItems: 'set_with_removed_items',
    mapWithRemovedItems: 'map_with_removed_items',
    mapTypeParamsMissing: 'map_type_params_missing',
    mapKeyTypeUnsupported: 'map_key_type_unsupported',
    mapValueTypeUnsupported: 'map_value_type_unsupported',
    mapValueStructNameMissing: 'map_value_struct_name_missing',
    taggedStructTerminatorMissing: 'tagged_struct_terminator_missing',
  },
  structLayouts: {
    invalidPropertyBag: 'invalid_property_bag',
    unsupportedPropertyBagLayout: 'unsupported_property_bag_layout',
    propertyBagLimit: 'property_bag_limit',
    invalidInstanceSpan: 'invalid_instance_span',
    bodyInstanceNativeLayoutUnknown: 'body_instance_native_layout_unknown',
  },
  boundedSubobject: {
    subobjectBudgetExhausted: 'subobject_budget_exhausted',
  },
});

// Stop the enclosing field when its element boundary is unknown. The next
// property still has an independent outer tag and can be read normally.
export class PropertyReadError extends Error {
  constructor(issue) {
    super(issue.reason);
    this.issue = issue;
  }
}

export const CONFIGURED_PROPERTY_READ_REASON_CODES = Object.freeze(
  Object.values(PROPERTY_READ_REASON_GROUPS).flatMap(group => Object.values(group)),
);

export const GENERIC_CONTAINER_FALLBACK_REASON = 'container_deferred';

export const REQUIRED_CONTAINER_PROPERTY_TYPES = Object.freeze([
  'ArrayProperty',
  'SetProperty',
  'MapProperty',
]);
