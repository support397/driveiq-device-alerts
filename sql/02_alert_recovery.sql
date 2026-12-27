/* Additive migration for the revised alert rules. Run once in the Fuelark
   database before deploying the updated monitor. No existing data is deleted. */
SET XACT_ABORT ON;
BEGIN TRY
    BEGIN TRANSACTION;

    IF OBJECT_ID('dbo.DeviceAlertNetworkRecovery', 'U') IS NULL
    BEGIN
        CREATE TABLE dbo.DeviceAlertNetworkRecovery (
            DeviceInfoId int NOT NULL CONSTRAINT PK_DeviceAlertNetworkRecovery PRIMARY KEY,
            EvidenceJson nvarchar(2000) NOT NULL
                CONSTRAINT CK_DeviceAlertNetworkRecovery_Json CHECK (ISJSON(EvidenceJson)=1),
            UpdatedUtc datetime2(0) NOT NULL DEFAULT SYSUTCDATETIME()
        );
    END;

    IF OBJECT_ID('dbo.DeviceAlertSuppressedFaultHistory', 'U') IS NULL
    BEGIN
        CREATE TABLE dbo.DeviceAlertSuppressedFaultHistory (
            SuppressionId bigint IDENTITY(1,1) NOT NULL CONSTRAINT PK_DeviceAlertSuppressedFaultHistory PRIMARY KEY,
            UserId int NOT NULL,
            DeviceInfoId int NOT NULL,
            BlockingEventId bigint NULL,
            BlockingSinceUtc datetime2(3) NOT NULL,
            BlockingAlertType varchar(24) NOT NULL,
            SuppressedAlertType varchar(24) NOT NULL,
            ObservedPacketUtc datetime2(3) NOT NULL,
            ObservedReceiveUtc datetime2(3) NOT NULL,
            ObservedVoltage decimal(18,4) NULL,
            ObservedFuelEdc decimal(18,4) NULL,
            RecordedUtc datetime2(0) NOT NULL DEFAULT SYSUTCDATETIME(),
            CONSTRAINT UQ_DeviceAlertSuppressedFault UNIQUE
                (UserId,DeviceInfoId,BlockingSinceUtc,BlockingAlertType,SuppressedAlertType)
        );
    END;

    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;

