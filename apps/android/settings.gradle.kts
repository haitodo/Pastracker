pluginManagement {
    repositories {
        google()
        mavenCentral {
            providers.environmentVariable("PASTRACKER_MAVEN_CENTRAL_URL").orNull?.let { setUrl(it) }
        }
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral {
            providers.environmentVariable("PASTRACKER_MAVEN_CENTRAL_URL").orNull?.let { setUrl(it) }
        }
    }
}
rootProject.name = "PastrackerAndroid"
include(":app")
