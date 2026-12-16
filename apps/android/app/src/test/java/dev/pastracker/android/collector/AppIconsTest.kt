package dev.pastracker.android.collector

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AppIconsTest {
    @Test
    fun activityLookupFailureTriesApplicationThenStops() {
        val result = firstUsableIcon<String>(
            listOf({ throw SecurityException() }, { "application" }, { throw AssertionError() }),
        ) { it.toByteArray() }
        assertArrayEquals("application".toByteArray(), result.bytes)
        assertNull(result.failure)
    }

    @Test
    fun brokenOrTransparentDrawablesDoNotMaskAliases() {
        val result = firstUsableIcon(listOf({ 1 }, { 2 }, { 3 })) {
            when (it) {
                1 -> error("unrenderable")
                2 -> null
                else -> byteArrayOf(42)
            }
        }
        assertArrayEquals(byteArrayOf(42), result.bytes)
    }

    @Test
    fun reportsSafeFailureCodesAndSignalsCacheInvalidation() {
        val denied = firstUsableIcon<String>(listOf({ throw SecurityException("private") })) { null }
        assertEquals("permission", denied.failure)
        assertNull(denied.bytes)
        assertEquals("render", firstUsableIcon(listOf({ "icon" })) { null }.failure)
        val version = AppIconUpdates.revision.value
        AppIconUpdates.invalidate()
        assertEquals(version + 1, AppIconUpdates.revision.value)
    }
}
