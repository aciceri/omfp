package tech.okashi.omfp.core

import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull

/** Reading JSON that a page wrote: every reader answers `null` for what is not of the asked kind. */
internal object Json {
    fun parse(text: String): JsonElement? = try {
        kotlinx.serialization.json.Json.parseToJsonElement(text)
    } catch (_: SerializationException) {
        null
    } catch (_: IllegalArgumentException) {
        null
    }

    fun objectOrNull(text: String): JsonObject? = parse(text) as? JsonObject

    fun string(value: JsonElement?): String? = (value as? JsonPrimitive)?.takeIf { it.isString }?.content

    /** A JSON `true` or `false`; a number or a text that reads like one is neither. */
    fun boolean(value: JsonElement?): Boolean? =
        (value as? JsonPrimitive)?.takeIf { !it.isString && value !is JsonNull }?.booleanOrNull

    fun number(value: JsonElement?): Double? =
        (value as? JsonPrimitive)?.takeIf { !it.isString && value !is JsonNull }?.doubleOrNull?.takeIf(Double::isFinite)

    fun integer(value: JsonElement?): Long? =
        (value as? JsonPrimitive)?.takeIf { !it.isString && value !is JsonNull }?.longOrNull

    fun array(value: JsonElement?): JsonArray? = value as? JsonArray

    /** [text] as a JSON string, which is also a JavaScript one. */
    fun quote(text: String): String = JsonPrimitive(text).toString()
}
