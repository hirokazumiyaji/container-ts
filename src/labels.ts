/** Every label of this library starts with it; options cannot set such labels. */
export const LABEL_PREFIX = "com.github.hirokazumiyaji.container-ts";

/**
 * Marks a container or network as created by this library. The value is its
 * name, because labels alone prove nothing: an image that was committed from a
 * container passes them on to every container that somebody runs from it.
 */
export const MANAGED_LABEL: string = LABEL_PREFIX;
/**
 * The generation: random per create. A name can be reused by a replacement,
 * so ownership is always decided by this label and never by the name.
 */
export const CREATION_LABEL: string = `${LABEL_PREFIX}.creation`;
/** Digest of the options a shared container was created with. */
export const REUSE_LABEL: string = `${LABEL_PREFIX}.reuse`;
export const REUSE_GROUP_LABEL: string = `${LABEL_PREFIX}.reuse-group`;
