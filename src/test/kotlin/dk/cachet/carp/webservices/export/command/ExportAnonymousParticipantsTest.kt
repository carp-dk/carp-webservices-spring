package dk.cachet.carp.webservices.export.command

import dk.cachet.carp.common.application.UUID
import dk.cachet.carp.studies.domain.users.StagedParticipantGroup
import dk.cachet.carp.webservices.account.service.AccountService
import dk.cachet.carp.webservices.common.services.CoreServiceContainer
import dk.cachet.carp.webservices.export.command.impl.ExportAnonymousParticipants
import dk.cachet.carp.webservices.export.domain.Export
import dk.cachet.carp.webservices.export.service.ResourceExporterService
import dk.cachet.carp.webservices.file.util.FileUtil
import dk.cachet.carp.webservices.security.authentication.oauth2.issuers.keycloak.domain.MagicLinkResponse
import dk.cachet.carp.webservices.study.domain.AnonymousParticipantRequest
import dk.cachet.carp.webservices.study.service.AnonymousService
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.flow.asFlow
import kotlinx.coroutines.runBlocking
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Nested
import java.nio.file.Files
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse

class ExportAnonymousParticipantsTest {
    private val services = mockk<CoreServiceContainer>()
    private val accountService = mockk<AccountService>()
    private val anonymousService = mockk<AnonymousService>()
    private val fileUtil = mockk<FileUtil>()
    private val resourceExporter = mockk<ResourceExporterService>()

    private val payload =
        AnonymousParticipantRequest(
            amountOfAccounts = 1,
            expirationSeconds = 1L,
            clientId = "id",
            redirectUri = "uri",
            participantRoleName = "role",
            subdomain = null,
        )

    @Nested
    inner class CanExecute {
        private val entry =
            mockk<Export> {
                every { studyId } returns UUID.randomUUID().stringRepresentation
            }

        @Test
        fun `should return false if there is no protocol`() {
            every { services.studyService } returns
                mockk {
                    coEvery { getStudyDetails(any()) } returns
                        mockk {
                            every { protocolSnapshot } returns null
                        }
                    coEvery { getStudyStatus(any()) } returns
                        mockk {
                            every { canDeployToParticipants } returns true
                        }
                }

            val command =
                ExportAnonymousParticipants(
                    entry,
                    payload,
                    services,
                    anonymousService,
                    accountService,
                    resourceExporter,
                    fileUtil,
                )
            val canExecute = command.canExecute().first

            assertFalse(canExecute)
        }

        @Test
        fun `should return false if the participant role is not in the protocol`() {
            every { services.studyService } returns
                mockk {
                    coEvery { getStudyDetails(any()) } returns
                        mockk {
                            every { protocolSnapshot } returns
                                mockk {
                                    every { participantRoles } returns emptySet()
                                }
                        }
                    coEvery { getStudyStatus(any()) } returns
                        mockk {
                            every { canDeployToParticipants } returns true
                        }
                }

            val command =
                ExportAnonymousParticipants(
                    entry,
                    payload,
                    services,
                    anonymousService,
                    accountService,
                    resourceExporter,
                    fileUtil,
                )
            val canExecute = command.canExecute().first

            assertFalse(canExecute)
        }

        @Test
        fun `should return false if the amount of accounts is not in the range`() {
            every { services.studyService } returns
                mockk {
                    coEvery { getStudyDetails(any()) } returns
                        mockk {
                            every { protocolSnapshot } returns
                                mockk {
                                    every { participantRoles } returns
                                        setOf(
                                            mockk {
                                                every { role } returns payload.participantRoleName
                                            },
                                        )
                                }
                        }
                    coEvery { getStudyStatus(any()) } returns
                        mockk {
                            every { canDeployToParticipants } returns true
                        }
                }

            val command =
                ExportAnonymousParticipants(
                    entry,
                    payload.copy(amountOfAccounts = 0),
                    services,
                    anonymousService,
                    accountService,
                    resourceExporter,
                    fileUtil,
                )
            val canExecute = command.canExecute().first

            assertFalse(canExecute)
        }

        @Test
        fun `should return false if the study is not live`() {
            every { services.studyService } returns
                mockk {
                    coEvery { getStudyDetails(any()) } returns
                        mockk {
                            every { protocolSnapshot } returns
                                mockk {
                                    every { participantRoles } returns
                                        setOf(
                                            mockk {
                                                every { role } returns payload.participantRoleName
                                            },
                                        )
                                }
                        }
                    coEvery { getStudyStatus(any()) } returns
                        mockk {
                            every { canDeployToParticipants } returns false
                        }
                }

            val command =
                ExportAnonymousParticipants(
                    entry,
                    payload,
                    services,
                    anonymousService,
                    accountService,
                    resourceExporter,
                    fileUtil,
                )
            val canExecute = command.canExecute().first

            assertFalse(canExecute)
        }
    }

    @Nested
    inner class Execute {
        private val studyId = UUID.randomUUID()
        private val csv = Files.createTempFile("anonymous-participants", ".csv")
        private val entry =
            mockk<Export> {
                every { studyId } returns this@Execute.studyId.stringRepresentation
                every { fileName } returns csv.fileName.toString()
                every { relativePath } returns csv.parent.toString()
            }

        @AfterEach
        fun deleteCsv() {
            Files.deleteIfExists(csv)
        }

        @Test
        fun `requests accounts from Keycloak in chunks and writes them all to one CSV`() {
            val requestedChunks = mutableListOf<Int>()
            every { fileUtil.resolveFileStoragePathForFilenameAndRelativePath(any(), any()) } returns csv
            coEvery {
                accountService.generateAnonymousAccountBulk(any(), any(), any(), any(), any(), any())
            } answers {
                val count = arg<Int>(4)
                requestedChunks.add(count)
                List(count) { MagicLinkResponse(UUID.randomUUID().stringRepresentation, "link") }.asFlow()
            }
            coEvery { anonymousService.bulkAddParticipantsAndGroups(studyId, "role", any()) } answers {
                arg<List<Pair<String, String>>>(2).map { (userId, _) ->
                    mockk<StagedParticipantGroup> {
                        every { id } returns UUID(userId)
                        every { participantIds } returns setOf(UUID(userId))
                    }
                }
            }
            coEvery { anonymousService.recordCleanupSchedule(studyId, any(), any()) } returns Unit

            val command =
                ExportAnonymousParticipants(
                    entry,
                    payload.copy(amountOfAccounts = 12, expirationSeconds = 60),
                    services,
                    anonymousService,
                    accountService,
                    resourceExporter,
                    fileUtil,
                    bulkChunkSize = 5,
                )
            runBlocking { command.execute() }

            assertEquals(listOf(5, 5, 2), requestedChunks)
            val rows = Files.readAllLines(csv)
            assertEquals(ExportAnonymousParticipants.CSV_HEADER, rows.first())
            assertEquals(12, rows.drop(1).map { it.substringBefore(',') }.toSet().size)
            coVerify(exactly = 1) { anonymousService.recordCleanupSchedule(studyId, any(), 12L) }
        }
    }
}
