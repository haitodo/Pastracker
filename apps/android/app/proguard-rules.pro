-keep class dev.pastracker.android.core.NativeBridge { *; }

# Room 2.6 creates WorkManager's database by reflection during AndroidX Startup.
# Its bundled rule keeps the class name but R8 can still remove the constructor.
-keep class androidx.work.impl.WorkDatabase_Impl {
    public <init>();
}
